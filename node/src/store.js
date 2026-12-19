// On-disk data: an append-only block log (blocks are written in the order they were accepted, so parents always come
// first), final checkpoint certificates and the address manager's tables. At start-up the node loads its latest
// snapshot and replays only the blocks stored after it; without a usable snapshot it replays the whole block log
// (without re-checking proof of work, which it checked before writing) to rebuild the DAG and the state.
//
// blocks.dat   = repeated [u32 big-endian length][raw block]. A torn record at the end (power loss) is cut off.
// cold.dat     = the bulky data of old blocks (Chain._freeze), same framing, v8-serialised records.
// archive.dat  = the entries of pruned blocks (Chain._archiveRecord), same framing (audit F-08).
// snapshot.dat = the latest snapshot (Chain.snapshotState) with the length and SHA-256 of the block log, cold.dat
//                and archive.dat it was taken with. Written to a new file and renamed, after the others are synced.
// cold.dat and archive.dat are only ever appended to; a snapshot names how much of each it covers, and anything
// after that (written before a crash) is cut off when the snapshot is loaded.

import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import crypto from 'node:crypto';

/** An append-only file of [u32 length][v8 record], with a running SHA-256 of its bytes. */
class RecordFile {
  constructor(file) {
    this.file = file;
    this.fd = fs.openSync(file, fs.existsSync(file) ? 'r+' : 'w+');
    this.size = null; // unknown until reset() (start from nothing) or resume() (continue after a snapshot)
  }

  reset() {
    fs.ftruncateSync(this.fd, 0);
    this.size = 0;
    this.hash = crypto.createHash('sha256');
  }

  append(value) {
    if (this.size === null) this.reset(); // nobody resumed it: start it again
    const body = v8.serialize(value);
    const buf = Buffer.alloc(4 + body.length);
    buf.writeUInt32BE(body.length, 0);
    body.copy(buf, 4);
    fs.writeSync(this.fd, buf, 0, buf.length, this.size);
    this.hash.update(buf);
    const at = this.size;
    this.size += buf.length;
    return at;
  }

  get(at) {
    const head = Buffer.alloc(4);
    fs.readSync(this.fd, head, 0, 4, at);
    const body = Buffer.alloc(head.readUInt32BE(0));
    fs.readSync(this.fd, body, 0, body.length, at + 4);
    return v8.deserialize(body);
  }

  /** { size, sha256 } of everything written so far. */
  mark() { return { size: this.size, sha256: this.hash.copy().digest('hex') }; }

  /**
   * Keep the first mark.size bytes (checked against mark.sha256) and drop the rest. With `records`, also returns every
   * record in that part, in order. Reads in slices and yields between them, so a stand-in server keeps answering.
   */
  async resume(mark, { records = false } = {}) {
    if (fs.fstatSync(this.fd).size < mark.size) throw new Error(`${path.basename(this.file)} is shorter than the snapshot says`);
    const hash = crypto.createHash('sha256'), out = [];
    const SLICE = 8 * 1024 * 1024;
    let pos = 0, carry = Buffer.alloc(0);
    while (pos < mark.size) {
      const n = Math.min(SLICE, mark.size - pos);
      const buf = Buffer.alloc(n);
      const got = await readAt(this.fd, buf, pos);
      if (got !== n) throw new Error(`${path.basename(this.file)}: short read`);
      hash.update(buf);
      pos += n;
      if (records) {
        let b = carry.length ? Buffer.concat([carry, buf]) : buf, at = 0;
        while (at + 4 <= b.length && at + 4 + b.readUInt32BE(at) <= b.length) {
          const len = b.readUInt32BE(at);
          out.push(v8.deserialize(b.subarray(at + 4, at + 4 + len)));
          at += 4 + len;
        }
        carry = Buffer.from(b.subarray(at));
      }
    }
    if (records && carry.length) throw new Error(`${path.basename(this.file)}: the snapshot ends inside a record`);
    if (hash.copy().digest('hex') !== mark.sha256) throw new Error(`${path.basename(this.file)} does not match the snapshot`);
    fs.ftruncateSync(this.fd, mark.size);
    this.size = mark.size;
    this.hash = hash;
    return out;
  }

  sync() { fs.fsyncSync(this.fd); }
  close() { try { fs.closeSync(this.fd); } catch { /* closed */ } }
}

function readAt(fd, buf, pos) {
  return new Promise((resolve, reject) => fs.read(fd, buf, 0, buf.length, pos, (e, n) => (e ? reject(e) : resolve(n))));
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.lockFile = path.join(dir, 'LOCK');
    try {
      const fd = fs.openSync(this.lockFile, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(fs.readFileSync(this.lockFile, 'utf8'));
      if (pid && pid !== process.pid && alive(pid)) throw new Error(`data directory ${dir} is in use by process ${pid}`);
      fs.writeFileSync(this.lockFile, String(process.pid));
    }
    this.blocksFile = path.join(dir, 'blocks.dat');
    this.fd = fs.openSync(this.blocksFile, 'a+');
    this.unsynced = 0;
    // cold.dat: the bulky per-block data of blocks far below the finality depth (raw bytes, transactions, receipts,
    // payments), moved out of memory by Chain and read back on demand. archive.dat: the entries of pruned blocks.
    // Both are kept across restarts for the snapshot (see the header); a full replay starts them again (startFresh).
    this.cold = new RecordFile(path.join(dir, 'cold.dat'));
    this.archiveFile = new RecordFile(path.join(dir, 'archive.dat'));
    this.snapshotFile = path.join(dir, 'snapshot.dat');
    this.blockCount = 0; // records in blocks.dat (readBlocks, appendBlock)
  }

  /** Append one cold record (any v8-serialisable value); returns its offset. */
  putCold(value) { return this.cold.append(value); }

  /** The cold record at `at`. */
  getCold(at) { return this.cold.get(at); }

  /** Append one pruned block's entry to the archive. */
  appendArchive(record) { this.archiveFile.append(record); }

  /** No usable snapshot: empty cold.dat and archive.dat (the full replay writes them again) and drop the snapshot. */
  startFresh() {
    this.cold.reset();
    this.archiveFile.reset();
    try { fs.unlinkSync(this.snapshotFile); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }

  /** The latest snapshot, or null when there is none or it cannot be read. */
  readSnapshot() {
    try { return v8.deserialize(fs.readFileSync(this.snapshotFile)); } catch { return null; }
  }

  /**
   * Continue from `snap`: check that the block log holds at least the blocks it covers, check cold.dat and
   * archive.dat against it and cut off what was written after it. Returns the archive records. Throws when the files
   * do not match (the caller then calls startFresh and replays everything).
   */
  async resumeFrom(snap) {
    if (!snap.files || this.blockCount < snap.files.blocks) throw new Error('the block log holds fewer blocks than the snapshot');
    await this.cold.resume(snap.files.cold);
    return this.archiveFile.resume(snap.files.archive, { records: true });
  }

  /**
   * Write `snap` (Chain.snapshotState) with the lengths and hashes of the files it relies on. Those are synced first
   * and the snapshot is written to a new file and renamed, so a crash leaves either the old snapshot or the new one.
   */
  writeSnapshot(snap) {
    this.sync(true);
    this.cold.sync();
    this.archiveFile.sync();
    const body = v8.serialize({ ...snap, files: { blocks: this.blockCount, cold: this.cold.mark(), archive: this.archiveFile.mark() } });
    const tmp = this.snapshotFile + '.new';
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, this.snapshotFile);
    try { const d = fs.openSync(this.dir, 'r'); fs.fsyncSync(d); fs.closeSync(d); } catch { /* not supported here */ }
    return body.length;
  }

  /** Every stored raw block, in order. Cuts a torn tail. */
  readBlocks() {
    const buf = fs.readFileSync(this.blocksFile);
    const out = [];
    let pos = 0;
    while (pos + 4 <= buf.length) {
      const len = buf.readUInt32BE(pos);
      if (pos + 4 + len > buf.length) break;
      out.push(new Uint8Array(buf.subarray(pos + 4, pos + 4 + len)));
      pos += 4 + len;
    }
    if (pos !== buf.length) fs.truncateSync(this.blocksFile, pos);
    this.blockCount = out.length;
    return out;
  }

  appendBlock(raw) {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(raw.length, 0);
    fs.writeSync(this.fd, Buffer.concat([head, Buffer.from(raw)]));
    this.blockCount++;
    if (++this.unsynced >= 8) this.sync();
  }

  sync(always = false) {
    if (this.unsynced || always) { fs.fsyncSync(this.fd); this.unsynced = 0; }
  }

  /** The parsed file, or `fallback` when it does not exist. With strict, a file that exists but cannot be read or
   *  parsed throws instead of counting as empty (audit NA-17: the record of signed checkpoints). */
  readJson(name, fallback, { strict = false } = {}) {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')); } catch (e) {
      if (strict && e.code !== 'ENOENT') throw new Error(`${name} cannot be read: ${e.message}`);
      return fallback;
    }
  }

  /** Write a JSON file atomically and durably: the new copy is flushed to disk before it replaces the old one, and the
   *  rename is flushed too, so a power cut leaves either the old or the new file (audit NA-17). */
  writeJson(name, value) {
    const f = path.join(this.dir, name);
    const fd = fs.openSync(f + '.new', 'w', 0o600);
    try { fs.writeSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(f + '.new', f);
    try { const d = fs.openSync(this.dir, 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* not supported here (Windows) */ }
  }

  /**
   * Move the data of another network (another genesis) aside into old-network-<time>/ and start an empty block log.
   * Peer addresses are kept: the same hosts serve the new network. Returns the folder name.
   */
  archive() {
    this.sync();
    fs.closeSync(this.fd);
    const sub = 'old-network-' + new Date().toISOString().replace(/[:.]/g, '-');
    fs.mkdirSync(path.join(this.dir, sub));
    for (const f of ['blocks.dat', 'certs.json', 'anchors.json', 'signed-checkpoints.json', 'signed-fund.json']) {
      try { fs.renameSync(path.join(this.dir, f), path.join(this.dir, sub, f)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    this.fd = fs.openSync(this.blocksFile, 'a+');
    this.blockCount = 0;
    return sub;
  }

  close() {
    try { this.sync(); fs.closeSync(this.fd); } catch { /* closed */ }
    this.cold.close();
    this.archiveFile.close();
    try { if (Number(fs.readFileSync(this.lockFile, 'utf8')) === process.pid) fs.unlinkSync(this.lockFile); } catch { /* gone */ }
  }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
