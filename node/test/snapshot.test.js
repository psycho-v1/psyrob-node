// Start-up snapshots (audit F-08): a node restarted from its snapshot and block archive must hold exactly what a full
// replay of its stored blocks builds (every block entry with its cold data, the state, the indexes), keep accepting
// blocks the same way, survive a crash between snapshots, and fall back to a full replay when anything does not match.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { testChain, mineOne, blockOn, key, hex } from './helpers.js';
import { Store } from '../src/store.js';
import { Node } from '../src/node.js';
import { SNAPSHOT_FORMAT } from '../src/consensus.js';
import { signTx } from '../src/tx.js';

const A = key(1), B = key(2), C = key(3);
const PARAMS = { finalityDepth: 20, mergeDepth: 5 };
const COLD = ['raw', 'body', 'receipts', 'accepted', 'skipped', 'systemReceipts', 'colours', 'paid', 'undo', 'redo', 'stateRoot', 'hashBytes'];
const HEADER = ['version', 'parents', 'timestamp', 'target', 'blueScore', 'blueWork', 'gasLimit', 'gasUsed', 'baseFee', 'miner', 'stateRoot', 'txRoot', 'receiptsRoot', 'acceptedTxRoot', 'extra', 'nonce', 'minerSig'];

/** A comparable form: Maps and Sets sorted, bytes as hex, bigints tagged, object keys sorted. */
function canon(x) {
  if (x === undefined) return '<undefined>';
  if (x === null || typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean') return x;
  if (typeof x === 'bigint') return 'n' + x;
  if (x instanceof Uint8Array) return 'b' + hex(x);
  if (x instanceof Map) return ['<Map>', ...[...x].map(([k, v]) => [canon(k), canon(v)]).sort((a, b) => (JSON.stringify(a[0]) < JSON.stringify(b[0]) ? -1 : 1))];
  if (x instanceof Set) return ['<Set>', ...[...x].map(canon).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))];
  if (Array.isArray(x)) return x.map(canon);
  return Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])]));
}

/** Every block entry as the chain answers for it (cold data read back), without where it is stored. */
function entry(e) {
  const o = {};
  for (const k of new Set([...Object.keys(e), ...COLD])) if (!['chainRef', 'coldAt', 'header'].includes(k)) o[k] = e[k];
  o.header = Object.fromEntries(HEADER.map((k) => [k, e.header[k]]));
  return JSON.stringify(canon(o));
}

function dump(chain) {
  const blocks = new Map([...chain.dag.blocks.values()].map((e) => [e.hash, entry(e)]));
  const rest = JSON.stringify(canon({
    tip: chain.tip.hash, stateAt: chain.stateAt, chain: chain.chain, txIndex: chain.txIndex, acceptedBy: chain.acceptedBy, tips: chain.dag.tips,
    prunedTo: chain.prunedTo, frozenTo: chain.frozenTo, finalCheckpoint: chain.finalCheckpoint, certs: chain.certs, state: new Map(chain.state.records()),
    root: chain.state.root(), byBlueScore: chain.dag.byBlueScore, maxBlueScore: chain.dag.maxBlueScore,
  }));
  return { blocks, rest };
}

function assertSameChain(got, want, what) {
  const g = dump(got), w = dump(want);
  assert.equal(g.blocks.size, w.blocks.size, `${what}: number of blocks`);
  for (const [h, s] of w.blocks) assert.equal(g.blocks.get(h), s, `${what}: block ${h}`);
  assert.equal(g.rest, w.rest, `${what}: chain, indexes and state`);
}

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `psy-snap-${name}-`));
const copyDir = (from, name) => { const to = tmp(name); fs.cpSync(from, to, { recursive: true }); fs.rmSync(path.join(to, 'LOCK'), { force: true }); return to; };

/** Some forks (two blocks on one parent, merged by the next) and transfers, so reds, merges and receipts exist. */
async function grow(t, n, { forkEvery = 15, txAt = new Set() } = {}) {
  let nonce = t.nonce ?? 0n;
  for (let i = 0; i < n; i++) {
    t.advance(10);
    if (txAt.has(i)) {
      const tx = signTx({ nonce: nonce++, to: B.addr, value: 1000n + BigInt(i), gasLimit: 21000, gasPrice: 2_000_000_000n }, A.sk, t.params);
      await t.chain.readAtTip((view, ctx) => t.mempool.add(tx.raw, view, ctx.baseFee, ctx.timestamp));
    }
    if (i % forkEvery === 7) {
      const tipHash = t.chain.tip.hash;
      for (const m of [B, C]) await t.chain.addBlock(await blockOn(t, [tipHash], m));
    } else await mineOne(t, A);
  }
  t.nonce = nonce;
}

test('snapshot: a chain restored from its snapshot and block archive equals the original and keeps accepting blocks', async () => {
  const dir = tmp('chain');
  const store = new Store(dir);
  store.startFresh();
  let dir2, store2;
  try {
    const t = await testChain({ params: PARAMS, cold: store });
    await grow(t, 230, { txAt: new Set([2, 40, 41, 120, 200]) });
    assert.ok(t.chain.prunedTo > 0 && store.archiveFile.size > 0, 'blocks were pruned and archived');
    assert.ok(t.chain.dag.tips.size >= 1 && t.chain.txIndex.size === 5, 'the transfers were accepted');
    store.writeSnapshot(await t.chain.exclusive(async () => t.chain.snapshotState()));

    dir2 = copyDir(dir, 'chain2');
    store2 = new Store(dir2);
    const snap = store2.readSnapshot();
    assert.equal(snap.format, SNAPSHOT_FORMAT);
    const archive = await store2.resumeFrom(snap);
    assert.ok(archive.length > 50, `${archive.length} archived blocks`);
    const t2 = await testChain({ params: PARAMS, cold: store2 });
    t2.setTime(t.now());
    t2.chain.restoreSnapshot(snap, archive);
    assertSameChain(t2.chain, t.chain, 'restored');

    // the same new blocks (more forks, a transfer, another pruning round) on both
    const before = t.chain.dag.blocks.size;
    await grow(t, 120, { txAt: new Set([5, 90]) });
    const added = [...t.chain.dag.blocks.values()].slice(before);
    for (const e of added) {
      t2.setTime(e.header.timestamp + 1);
      assert.equal((await t2.chain.addBlock(e.raw)).status, 'added');
    }
    assertSameChain(t2.chain, t.chain, 'after 120 more blocks');
  } finally {
    store.close();
    store2?.close();
    for (const d of [dir, dir2]) if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- the node: restart, crash, damaged files

async function startNode(datadir, genesisFile, clock, extra = {}) {
  const log = [];
  const node = await new Node({
    genesisFile, datadir, paramOverrides: PARAMS, p2pHost: '127.0.0.1', p2pPort: null, seeds: [], httpHost: '127.0.0.1', httpPort: 0,
    powWorker: false, now: () => clock.t, log: (m) => log.push(m), ...extra,
  }).start();
  node.testLog = log;
  return node;
}

/** Mine on a running node: blocks go through its chain, so it stores them like blocks from peers. */
async function mineOn(node, clock, n) {
  const t = { chain: node.chain, mempool: node.mempool, params: node.params };
  for (let i = 0; i < n; i++) { clock.t += 10; await mineOne(t, A); }
}

/** Stop without a snapshot, like a crash or a kill after the last periodic snapshot. */
async function crash(node) {
  node.http?.closeAllConnections?.();
  await new Promise((r) => node.http.close(r));
  node.store.close();
}

test('snapshot: the node restarts from its snapshot, after a crash replays only the newer blocks, and replays everything when a file is damaged', { timeout: 300_000 }, async () => {
  const dirs = [];
  const mk = (n) => { const d = tmp(n); dirs.push(d); return d; };
  const gdir = mk('genesis');
  const start = Math.floor(Date.now() / 1000) - 100_000;
  const genesisFile = path.join(gdir, 'genesis.json');
  fs.writeFileSync(genesisFile, JSON.stringify({ config: { chainId: 1337, timestamp: start, target: '0x' + ((1n << 256n) / 4n).toString(16), devBeneficiary: '0x' + '22'.repeat(20) }, params: { pow: { memoryKiB: 8, iterations: 1 } } }));
  const clock = { t: start };
  const nodes = [];
  try {
    // 1. first run: blocks, a clean stop (snapshot at the tip)
    const dirA = mk('a');
    let a = await startNode(dirA, genesisFile, clock);
    nodes.push(a);
    await mineOn(a, clock, 160);
    assert.ok(a.lastSnapshot >= 100, 'a periodic snapshot was written');
    const tipA = a.chain.tip.hash;
    await a.stop();
    nodes.pop();

    // 2. restart: loads the snapshot, replays nothing, and equals a full replay of the same data
    const dirFull = copyDir(dirA, 'full');
    dirs.push(dirFull);
    a = await startNode(dirA, genesisFile, clock);
    nodes.push(a);
    assert.ok(a.testLog.some((l) => /^loaded the snapshot at chain height 160 .*replaying the 0 blocks/.test(l)), a.testLog.join('\n'));
    assert.equal(a.chain.tip.hash, tipA);
    const full = await startNode(dirFull, genesisFile, clock, { fullReplay: true });
    nodes.push(full);
    assert.ok(full.testLog.some((l) => /full replay requested/.test(l)));
    assertSameChain(a.chain, full.chain, 'snapshot start vs full replay');
    await full.stop();
    nodes.pop();

    // 3. more blocks, then a crash: the next start loads the last snapshot and replays only the blocks after it
    await mineOn(a, clock, 130); // passes a periodic snapshot only if 10 minutes went by: not in a test, so it is the start one
    const tipB = a.chain.tip.hash;
    await crash(a);
    nodes.pop();
    const dirFull2 = copyDir(dirA, 'full2');
    dirs.push(dirFull2);
    a = await startNode(dirA, genesisFile, clock);
    nodes.push(a);
    assert.ok(a.testLog.some((l) => /^loaded the snapshot at chain height 160 .*replaying the 13\d blocks stored after it/.test(l)), a.testLog.join('\n'));
    assert.equal(a.chain.tip.hash, tipB);
    const full2 = await startNode(dirFull2, genesisFile, clock, { fullReplay: true });
    nodes.push(full2);
    assertSameChain(a.chain, full2.chain, 'after a crash');
    await full2.stop();
    nodes.pop();
    await a.stop();
    nodes.pop();

    // 4. a damaged archive: the snapshot is refused and every block is replayed, with the same result
    const arch = path.join(dirA, 'archive.dat');
    const bytes = fs.readFileSync(arch);
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    fs.writeFileSync(arch, bytes);
    a = await startNode(dirA, genesisFile, clock);
    nodes.push(a);
    assert.ok(a.testLog.some((l) => /^snapshot not used \(archive\.dat does not match the snapshot\); replaying every stored block/.test(l)), a.testLog.join('\n'));
    assert.equal(a.chain.tip.hash, tipB);
    const dirFull3 = copyDir(dirA, 'full3');
    dirs.push(dirFull3);
    await a.stop();
    nodes.pop();
    // and the snapshot written after that full replay is good again
    a = await startNode(dirA, genesisFile, clock);
    nodes.push(a);
    assert.ok(a.testLog.some((l) => /^loaded the snapshot at chain height \d+ .*replaying the 0 blocks/.test(l)), a.testLog.join('\n'));
    const full3 = await startNode(dirFull3, genesisFile, clock, { fullReplay: true });
    nodes.push(full3);
    assertSameChain(a.chain, full3.chain, 'after the fallback');
  } finally {
    for (const n of nodes) await n.stop().catch(() => {});
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
});
