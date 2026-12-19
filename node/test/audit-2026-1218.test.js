// Fixes for the security audit PSY-NA-2026-1218 (node 11.3.4): each test fails on 11.3.4 and passes with its fix.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { testChain } from './helpers.js';
import { Rpc, RpcError } from '../src/rpc.js';
import { startHttp } from '../src/http.js';
import { P2P, Peer, MSG } from '../src/p2p.js';
import { decodeBlock, BLOCK_MAX_ITEMS } from '../src/block.js';
import { parseTx, TX_MAX_ITEMS } from '../src/tx.js';
import * as rlp from '../../common/rlp.js';

/** A list of n one-byte items, as raw RLP, without building n arrays: 0xf8/0xfb length prefix + n zero bytes. */
function bombList(n) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(n);
  const lenBytes = len.subarray(len.findIndex((b) => b !== 0));
  return Buffer.concat([Buffer.from([0xf7 + lenBytes.length]), lenBytes, Buffer.alloc(n, 0x01)]);
}

const elapsed = (fn) => { const t0 = performance.now(); try { fn(); } catch (e) { return { ms: performance.now() - t0, e }; } return { ms: performance.now() - t0, e: null }; };

test('NA-01: the RLP decoder stops at its item limit; blocks and transactions use one', () => {
  const big = bombList(4 * 1024 * 1024 - 16);
  const r = elapsed(() => rlp.decode(big, 1_600));
  assert.match(r.e?.message ?? '', /too many items/);
  assert.ok(r.ms < 100, `refused in ${r.ms.toFixed(1)} ms`);
  assert.equal(rlp.decode(rlp.encode([new Uint8Array(1), [new Uint8Array(2)]]), 4).length, 2, 'exactly at the limit is fine');
  assert.throws(() => rlp.decode(rlp.encode([new Uint8Array(1), [new Uint8Array(2)]]), 3), /too many items/);
  const b = elapsed(() => decodeBlock(big));
  assert.match(b.e?.message ?? '', /too many items/);
  assert.ok(b.ms < 100, `block refused in ${b.ms.toFixed(1)} ms`);
  const tx = elapsed(() => parseTx(new Uint8Array(bombList(128 * 1024 - 8)), { maxTxBytes: 131072, chainId: 87870n }));
  assert.ok(tx.e, 'the transaction bomb is refused');
  assert.ok(tx.ms < 50, `transaction refused in ${tx.ms.toFixed(1)} ms`);
  assert.ok(BLOCK_MAX_ITEMS >= 4 + 2000 + 8 * 27 && TX_MAX_ITEMS >= 14, 'the limits cover the largest valid block and transaction');
});

test('NA-01: oversized P2P messages are refused from their header and HELLO bombs are banned', async () => {
  const t = await testChain();
  const logs = [];
  const p2p = new P2P({ params: t.params, chain: t.chain, mempool: t.mempool, genesisHash: t.genesis.hash, listenPort: null, seeds: [], log: (m) => logs.push(m), onBlock: (r) => t.chain.addBlock(r) });
  const mk = (n) => {
    const socket = { destroyed: false, remoteAddress: `2001:db8:${n}::1`, remotePort: 1, writableLength: 0, write() {}, setNoDelay() {}, on() {}, setTimeout() {}, destroy() { this.destroyed = true; } };
    return { socket, peer: new Peer(p2p, socket, { outbound: false }) };
  };
  const header = (type, len) => { const b = Buffer.alloc(9); b.writeUInt32BE(t.params.networkMagic, 0); b.writeUInt8(type, 4); b.writeUInt32BE(len, 5); return b; };
  const frame = (type, pl) => Buffer.concat([header(type, pl.length), Buffer.from(pl)]);

  // a 4 MiB HELLO: banned from the header alone, nothing buffered
  const a = mk(1);
  a.peer.onData(header(MSG.HELLO, 4 * 1024 * 1024 - 16));
  assert.equal(a.socket.destroyed, true);
  assert.ok(p2p.bans.size >= 1, 'the sender is banned');
  // a small HELLO that is not valid RLP: banned like any malformed first message
  const b = mk(2);
  b.peer.onData(frame(MSG.HELLO, Buffer.from([0xf8, 0x05, 0x01])));
  await b.peer.queue;
  assert.equal(b.socket.destroyed, true, 'undecodable HELLO: ' + logs.join('; '));
  // an INV within the byte limit but full of one-byte items: refused at the item limit, quickly, and punished
  const c = mk(3);
  c.peer.helloSeen = true;
  const t0 = performance.now();
  c.peer.onData(frame(MSG.INV, bombList(30_000)));
  await c.peer.queue;
  assert.ok(performance.now() - t0 < 200);
  assert.ok(c.peer.score >= 20, 'punished');
  // an INV above its byte limit: banned from the header
  const d = mk(4);
  d.peer.helloSeen = true;
  d.peer.onData(header(MSG.INV, 1024 * 1024));
  assert.equal(d.socket.destroyed, true);
  // honest messages still pass
  const e = mk(5);
  e.peer.helloSeen = true;
  e.peer.onData(frame(MSG.INV, rlp.encode(Array.from({ length: 500 }, () => [rlp.int(1), new Uint8Array(32).fill(7)]))));
  await e.peer.queue;
  assert.equal(e.peer.score, 0, logs.join('; '));
  assert.equal(e.socket.destroyed, false);
});

test('NA-02: names from the object prototype are not RPC methods, and every answer is completed', async () => {
  const t = await testChain();
  const node = { chain: t.chain, params: t.params, mempool: t.mempool, p2p: null, finality: null, opts: { vhosts: ['*'] }, log() {} };
  node.rpc = new Rpc({ chain: t.chain, mempool: t.mempool, p2p: null, finality: null, node });
  for (const m of ['valueOf', 'toString', 'hasOwnProperty', 'constructor', '__proto__', 'isPrototypeOf']) {
    await assert.rejects(node.rpc.handle(m, []), (e) => e instanceof RpcError && e.code === -32601, m);
  }
  const server = await startHttp({ node, host: '127.0.0.1', port: 0 });
  try {
    const port = server.address().port;
    const post = (body) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: '/', method: 'POST', headers: { 'Content-Type': 'application/json' }, timeout: 5_000 }, (res) => {
        const parts = []; res.on('data', (x) => parts.push(x)); res.on('end', () => resolve(JSON.parse(Buffer.concat(parts).toString())));
      });
      r.on('timeout', () => { r.destroy(); reject(new Error('no answer within 5 s')); });
      r.on('error', reject);
      r.end(JSON.stringify(body));
    });
    const one = await post({ jsonrpc: '2.0', id: 1, method: 'valueOf', params: [] });
    assert.equal(one.error.code, -32601);
    const batch = await post([{ jsonrpc: '2.0', id: 1, method: 'toString' }, { jsonrpc: '2.0', id: 2, method: 'eth_chainId' }]);
    assert.equal(batch[0].error.code, -32601);
    assert.equal(BigInt(batch[1].result), t.params.chainId);
    assert.equal(server.timeout, 60_000, 'idle connections are closed');
  } finally { server.close(); }
});

test('NA-21: the log index lists exactly the blocks with matching logs, and a reorganisation is undone', async () => {
  const { EventIndex } = await import('../src/eventindex.js');
  const { artifacts } = await import('../src/genesis.js');
  const bytes = (hex) => Uint8Array.from(Buffer.from(hex, 'hex'));
  const A = (n) => bytes(n.toString(16).padStart(40, '0')), T = (n) => bytes(n.toString(16).padStart(64, '0'));
  const dag = new Map();
  const c = { chain: [null], dag: { get: (h) => dag.get(h) }, tip: { chainHeight: 0 } };
  let serial = 0;
  const add = (logs, at = c.chain.length) => {
    const id = 'b' + (++serial);
    dag.set(id, { receipts: logs.length ? [{ txHash: T(serial), logs: logs.map(([a, ...ts]) => ({ address: A(a), topics: ts.map(T), data: new Uint8Array(0) })) }] : [] });
    c.chain.length = at;
    c.chain[at] = id;
    c.tip.chainHeight = at;
  };
  for (let h = 1; h <= 400; h++) add(h % 3 ? [] : [[h % 4, 100 + (h % 5), 200 + (h % 2)]]);
  const ix = new EventIndex(c, artifacts());
  await ix.catchUp(7);
  const brute = (from, to, addrs, topics) => {
    const out = [];
    for (let h = from; h <= to; h++) {
      const logs = dag.get(c.chain[h]).receipts.flatMap((r) => r.logs);
      if (logs.some((l) => (!addrs || addrs.has(Buffer.from(l.address).toString('hex'))) && topics.every((alts, k) => !alts || alts.includes(Buffer.from(l.topics[k] ?? []).toString('hex'))))) out.push(h);
    }
    return out;
  };
  const hx = (b) => Buffer.from(b).toString('hex');
  const filters = [[null, []], [new Set([hx(A(1))]), []], [null, [[hx(T(102))]]], [new Set([hx(A(0)), hx(A(2))]), [null, [hx(T(201))]]], [new Set([hx(A(3))]), [[hx(T(100)), hx(T(104))], [hx(T(200))]]]];
  for (const [addrs, topics] of filters) for (const [from, to] of [[1, 400], [37, 290], [300, 300]]) assert.deepEqual(ix.logHeights(from, to, addrs, topics), brute(from, to, addrs, topics));
  // reorganisation: the last 10 blocks are replaced by blocks with other logs
  c.chain.length = 391;
  c.tip.chainHeight = 390;
  for (let h = 391; h <= 395; h++) add([[9, 109]], h);
  await ix.catchUp();
  assert.equal(ix.height, 395);
  for (const [addrs, topics] of [...filters, [new Set([hx(A(9))]), []]]) assert.deepEqual(ix.logHeights(1, 395, addrs, topics), brute(1, 395, addrs, topics));
});

test('NA-21: eth_getLogs reads only the matching blocks and returns what a full scan finds', async () => {
  const { key, mineOne } = await import('./helpers.js');
  const { signTx } = await import('../src/tx.js');
  const { ADDR } = await import('../src/params.js');
  const { contract } = await import('../../common/abicodec.js');
  const { keccak256 } = await import('../../common/crypto.js');
  const { artifacts } = await import('../src/genesis.js');
  const VE = contract(artifacts().VoteEscrow.abi, keccak256);
  const t = await testChain();
  const rich = key(1);
  const mine = async (n = 1) => { for (let i = 0; i < n; i++) { t.advance(10); await mineOne(t, rich); await t.chain.readAtTip((v) => t.mempool.prune(v)); } };
  await mine(30);
  let nonce = await t.chain.readAtTip((v) => v.getAccount(rich.addr).nonce);
  for (let round = 0; round < 3; round++) {
    const tx = signTx({ type: 2, nonce: nonce++, to: ADDR.voteEscrow, data: VE.encode('lock', []), value: 10n ** 18n, gasLimit: 3_000_000n, maxFee: 20_000_000_000n, maxPriorityFee: 0n }, rich.sk, t.params);
    await t.chain.readAtTip((view, ctx) => t.mempool.add(tx.raw, view, ctx.baseFee));
    await mine(3);
    await mine(20);
  }
  const node = { chain: t.chain };
  const rpc = new Rpc({ chain: t.chain, mempool: t.mempool, node });
  const logs = (f) => rpc.handle('eth_getLogs', [f]);
  // the old full scan, for comparison
  const full = [];
  for (let h = 0; h <= t.chain.tip.chainHeight; h++) {
    const cb = t.chain.dag.get(t.chain.chain[h]);
    let li = 0;
    (cb?.receipts ?? []).forEach((r, i) => { full.push(...rpc.logsOf(cb, r, i, li)); li += r.logs.length; });
  }
  assert.ok(full.length >= 3, 'the chain has logs');
  const all = await logs({ fromBlock: '0x0', toBlock: 'latest' });
  assert.deepEqual(all, full);
  const before = rpc.logReads.tokens;
  const ve = await logs({ fromBlock: '0x0', toBlock: 'latest', address: '0x' + Buffer.from(ADDR.voteEscrow).toString('hex') });
  assert.deepEqual(ve, full.filter((l) => l.address.toLowerCase() === ('0x' + Buffer.from(ADDR.voteEscrow).toString('hex'))));
  const read = before - rpc.logReads.tokens;
  assert.ok(read <= new Set(ve.map((l) => l.blockNumber)).size + 1, `read ${read} blocks for ${ve.length} logs, not the whole range of ${t.chain.tip.chainHeight}`);
  assert.deepEqual(await logs({ fromBlock: '0x0', toBlock: 'latest', topics: ['0x' + 'ab'.repeat(32)] }), []);
  // the shared budget: when it is used up, queries are refused instead of queued
  rpc.logReads.tokens = 0;
  rpc.logReads.perSec = 0;
  await assert.rejects(logs({ fromBlock: '0x0', toBlock: 'latest' }), /busy/);
});

test('NA-05: a block with a wrong target never reaches the proof-of-work worker', async () => {
  const { key, blockOn } = await import('./helpers.js');
  const { Node } = await import('../src/node.js');
  const { encodeBlock } = await import('../src/block.js');
  const t = await testChain();
  const A = key(1);
  t.advance(10);
  const raw = await blockOn(t, [t.chain.tip.hash], A);
  const b = decodeBlock(raw);
  const forged = encodeBlock({ ...b.header, target: (1n << 256n) - 1n }, b.txRaws, b.certs);
  let powCalls = 0;
  const points = [];
  const node = { chain: t.chain, log() {}, powPool: { check: async () => { powCalls++; return true; } } };
  const peer = { id: 'x', misbehave: (n, why) => points.push([n, why]) };
  assert.equal(await Node.prototype.receiveBlock.call(node, forged, peer), null);
  assert.equal(powCalls, 0, 'refused before the worker');
  assert.match(points[0]?.[1] ?? '', /wrong target/);
  assert.equal(points[0][0], 100);
  // an honest block still goes through the worker and in
  const r = await Node.prototype.receiveBlock.call(node, raw, peer);
  assert.equal(powCalls, 1);
  assert.equal(r.status, 'added');
});

test('NA-10: the stand-in server during replay checks the Host header and allows no other origin by default', async () => {
  const { startingServer } = await import('../src/node.js');
  const t = await testChain();
  const get = (port, host, path = '/health') => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: { Host: host } }, (res) => { res.resume(); res.on('end', () => resolve(res)); }).on('error', reject);
  });
  const node = { startup: { replayed: 1, of: 2 } };
  const s1 = await startingServer(node, t.genesis, { httpPort: 0, httpHost: '127.0.0.1' });
  try {
    const port = s1.address().port;
    assert.equal((await get(port, 'attacker.example')).statusCode, 403, 'DNS rebinding is refused');
    const ok = await get(port, `127.0.0.1:${port}`);
    assert.equal(ok.statusCode, 503);
    assert.equal(ok.headers['access-control-allow-origin'], undefined);
  } finally { s1.close(); }
  const s2 = await startingServer(node, t.genesis, { httpPort: 0, httpHost: '127.0.0.1', vhosts: ['rpc.psyrob.com'], cors: ['*'] });
  try {
    const port = s2.address().port;
    const ok = await get(port, 'rpc.psyrob.com');
    assert.equal(ok.statusCode, 503);
    assert.equal(ok.headers['access-control-allow-origin'], '*', 'as configured for the public node');
  } finally { s2.close(); }
});

test('NA-08: a download that stops moving is cut off and frees its slot', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { Downloads } = await import('../src/downloads.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psy-dl-'));
  fs.writeFileSync(path.join(dir, 'big.deb'), Buffer.alloc(20 * 1024 * 1024, 3));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ files: [{ name: 'big.deb' }] }));
  const d = new Downloads(dir, { concurrent: 1, minRate: 64 * 1024, window: 300 });
  const server = http.createServer((req, res) => d.serve(req, res, req.url, 'c' + Math.random(), {})).listen(0);
  const port = server.address().port;
  try {
    // a client that reads the headers and then nothing more
    const slow = http.get({ port, path: '/downloads/big.deb' }, (res) => { res.pause(); });
    slow.on('error', () => {});
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(d.active, 1, 'the slot is taken');
    for (let i = 0; i < 40 && d.active; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(d.active, 0, 'the slot is free again');
    slow.destroy();
    // a client that reads normally gets the whole file
    const got = await new Promise((resolve, reject) => http.get({ port, path: '/downloads/big.deb' }, (res) => { let n = 0; res.on('data', (c) => { n += c.length; }); res.on('end', () => resolve(n)); }).on('error', reject));
    assert.equal(got, 20 * 1024 * 1024);
  } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('NA-09: a wallet file cannot weaken its own key derivation or shorten its tag', async () => {
  const { encryptKey, decryptKey } = await import('../../miner/src/wallet.js');
  const key = new Uint8Array(32).fill(9);
  const w = encryptKey(key, 'pw');
  assert.deepEqual(decryptKey(w, 'pw'), key);
  assert.throws(() => decryptKey(w, 'nope'), /wrong password/);
  assert.throws(() => decryptKey({ ...w, N: 2 }, 'pw'), /unknown wallet file format/, 'weak scrypt cost');
  assert.throws(() => decryptKey({ ...w, r: 1 }, 'pw'), /unknown wallet file format/);
  assert.throws(() => decryptKey({ ...w, tag: w.tag.slice(0, 8) }, 'pw'), /unknown wallet file format/, '4-byte tag');
  assert.throws(() => decryptKey({ ...w, salt: '' }, 'pw'), /unknown wallet file format/);
});

test('NA-32, NA-18: fund approval digests are read once they are final, and only final ones are signed', async () => {
  const { updateFundDigests } = await import('../src/finality.js');
  const chain = { chain: [], dag: { get: (h) => ({ chainHeight: Number(h.slice(1)) }) }, finalCheckpoint: { hash: 'h0' }, tip: { chainHeight: 0, hash: 'h0' } };
  const grow = (to) => { for (let h = chain.chain.length; h <= to; h++) chain.chain[h] = 'h' + h; chain.tip = { chainHeight: to, hash: 'h' + to }; };
  const digests = [Uint8Array.of(1), Uint8Array.of(2), Uint8Array.of(3)];
  let reads = 0;
  const read = async (i) => { reads++; return digests[i]; };
  const cache = [];
  grow(100);
  await updateFundDigests(cache, 2, chain, read);
  assert.equal(reads, 2);
  assert.deepEqual(cache.map((e) => e.final), [false, false], 'not final yet: not to be signed');
  grow(150);
  chain.finalCheckpoint = { hash: 'h120' };
  reads = 0;
  await updateFundDigests(cache, 3, chain, read);
  assert.equal(reads, 1, 'only the new approval is read; the two old ones are now final');
  assert.deepEqual(cache.map((e) => e.final), [true, true, false]);
  for (let k = 0; k < 50; k++) { grow(151 + k); await updateFundDigests(cache, 3, chain, read); }
  assert.ok(reads <= 51, `final digests are not read again (${reads} reads in 50 tips)`);
  // the tip at which approval 2 was first seen leaves the chain (reorganisation): it starts again from the new tip
  chain.chain[150] = 'other';
  digests[2] = Uint8Array.of(9);
  chain.finalCheckpoint = { hash: 'h200' };
  await updateFundDigests(cache, 3, chain, read);
  assert.deepEqual(cache[2].d, Uint8Array.of(9));
  assert.equal(cache[2].final, false, 'the replaced approval is not final yet');
});

test('NA-24 (node): signatures after the quorum still go into the certificate waiting for a block', async () => {
  const { key, mineOne, hex } = await import('./helpers.js');
  const { checkpointDigest, BOOTSTRAP_EPOCH } = await import('../src/consensus.js');
  const { sig65, Finality } = await import('../src/finality.js');
  const B1 = key(11), B2 = key(12), B3 = key(13), A = key(1);
  const t = await testChain({ config: { bootstrapSigners: [B1, B2, B3].map((k) => '0x' + hex(k.addr)), bootstrapQuorum: 2 } });
  for (let i = 0; i < 70; i++) { t.advance(10); await mineOne(t, A); }
  // a node with all three keys: the quorum is reached at the second signature, the third is added afterwards
  const sent = [];
  const fin = new Finality({ chain: t.chain, p2p: { broadcastSig() {}, broadcastCert(c) { sent.push(c); } }, store: null, signerKeys: [B1.sk, B2.sk, B3.sk] });
  await fin.onTip();
  const n = t.chain.finalCheckpoint.number;
  assert.ok(n >= 1);
  assert.equal(fin.pendingCerts.get(n).sigs.length, 3, 'all three signatures');
  assert.equal(sent.filter((c) => c.number === n).at(-1).sigs.length, 3, 'the fuller certificate was passed on');
  assert.equal((await fin.certsForTemplate()).find((c) => c.number === n).sigs.length, 3, 'and is offered to block templates');
  // a node that holds two keys gets the fuller certificate from a peer
  const t2 = t; // same chain, a second node object
  const two = new Finality({ chain: t2.chain, p2p: { broadcastSig() {}, broadcastCert() {} }, store: null, signerKeys: [B1.sk, B2.sk] });
  const cb = t2.chain.dag.get(t2.chain.chain[n * t2.params.checkpointInterval]);
  const digest = checkpointDigest(t2.params.chainId, t2.chain.dag.genesis.header.timestamp, n, cb.hashBytes, cb.stateRoot);
  two.pendingCerts.set(n, { number: n, chainBlock: cb.hashBytes, stateRoot: cb.stateRoot, epoch: BOOTSTRAP_EPOCH, sigs: [B1, B2].map((k) => sig65(digest, k.sk)) });
  await two.addCert({ number: n, chainBlock: cb.hashBytes, stateRoot: cb.stateRoot, epoch: BOOTSTRAP_EPOCH, sigs: [B1, B2, B3].map((k) => sig65(digest, k.sk)) }, null);
  assert.equal(two.pendingCerts.get(n).sigs.length, 3, 'replaced by the fuller one');
  // a certificate with the same signer three times does not replace it
  await two.addCert({ number: n, chainBlock: cb.hashBytes, stateRoot: cb.stateRoot, epoch: BOOTSTRAP_EPOCH, sigs: [B1, B1, B1, B2].map((k) => sig65(digest, k.sk)) }, null);
  assert.equal(two.pendingCerts.get(n).sigs.length, 3);
});

test('NA-17: a record of signed checkpoints that cannot be read stops signing; writes are flushed', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { Store } = await import('../src/store.js');
  const { Finality } = await import('../src/finality.js');
  const { key, mineOne, hex } = await import('./helpers.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psy-st-'));
  try {
    const store = Object.create(Store.prototype);
    store.dir = dir;
    store.writeJson('signed-checkpoints.json', ['a:1']);
    assert.deepEqual(store.readJson('signed-checkpoints.json', [], { strict: true }), ['a:1']);
    assert.deepEqual(store.readJson('missing.json', ['x'], { strict: true }), ['x'], 'a missing file is not an error');
    fs.writeFileSync(path.join(dir, 'signed-checkpoints.json'), '["a:1", "a:2"'); // cut off by a power failure
    assert.throws(() => store.readJson('signed-checkpoints.json', [], { strict: true }), /cannot be read/);
    assert.deepEqual(store.readJson('signed-checkpoints.json', ['fallback']), ['fallback'], 'non-strict reads are unchanged');
    const B1 = key(11), B2 = key(12), B3 = key(13), A = key(1);
    const t = await testChain({ config: { bootstrapSigners: [B1, B2, B3].map((k) => '0x' + hex(k.addr)), bootstrapQuorum: 2 } });
    for (let i = 0; i < 70; i++) { t.advance(10); await mineOne(t, A); }
    const logs = [];
    const fin = new Finality({ chain: t.chain, p2p: { broadcastSig() {}, broadcastCert() {} }, store, signerKeys: [B1.sk, B2.sk], log: (m) => logs.push(m) });
    assert.match(fin.signBlocked ?? '', /cannot be read/);
    assert.ok(logs.some((m) => /NOT SIGNING/.test(m)));
    await fin.onTip();
    assert.equal(t.chain.finalCheckpoint.number, 0, 'nothing signed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('NA-06: runtimes without the December 2026 Node.js security releases are reported', async () => {
  const { runtimeStatus } = await import('../src/runtime.js');
  assert.equal(runtimeStatus('v24.21.0').outdated, true);
  assert.match(runtimeStatus('v24.21.0').update, /24\.24\.0/);
  assert.equal(runtimeStatus('v24.24.0').outdated, false);
  assert.equal(runtimeStatus('v24.30.1').outdated, false);
  assert.equal(runtimeStatus('v22.23.9').outdated, true);
  assert.equal(runtimeStatus('v22.24.0').outdated, false);
  assert.equal(runtimeStatus('v26.15.0').outdated, false);
  assert.equal(runtimeStatus('v23.11.0').outdated, true, 'an unsupported line');
  assert.equal(runtimeStatus('v20.19.0').outdated, true);
});

test('NA-07: CF-Connecting-IP counts only behind Cloudflare; forwarded requests are never local', async () => {
  const { clientIp, localRequest } = await import('../src/ws.js');
  assert.equal(clientIp('127.0.0.1', { 'cf-connecting-ip': '127.0.0.1' }), '127.0.0.1');
  assert.equal(clientIp('127.0.0.1', { 'cf-connecting-ip': '203.0.113.9' }), '127.0.0.1', 'ignored by default');
  assert.equal(clientIp('127.0.0.1', { 'cf-connecting-ip': '203.0.113.9' }, true), '203.0.113.9');
  assert.equal(localRequest('127.0.0.1', {}), true, 'the operator on this machine');
  assert.equal(localRequest('::1', {}), true);
  assert.equal(localRequest('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' }), false, 'a local proxy');
  assert.equal(localRequest('127.0.0.1', { via: '1.1 nginx' }), false);
  assert.equal(localRequest('127.0.0.1', { 'cf-connecting-ip': '127.0.0.1' }), false, 'a client that names itself 127.0.0.1');
  assert.equal(localRequest('203.0.113.9', {}), false);
  // over HTTP: a local-only method through a proxy that adds X-Forwarded-For is refused
  const t = await testChain();
  const node = { chain: t.chain, params: t.params, mempool: t.mempool, p2p: { peers: new Set(), status: () => [] }, finality: null, opts: { vhosts: ['*'] }, log() {} };
  node.rpc = new Rpc({ chain: t.chain, mempool: t.mempool, p2p: null, finality: null, node });
  const server = await startHttp({ node, host: '127.0.0.1', port: 0 });
  try {
    const port = server.address().port;
    const call = (headers) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: '/', method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
        const parts = []; res.on('data', (x) => parts.push(x)); res.on('end', () => resolve(JSON.parse(Buffer.concat(parts).toString())));
      });
      r.on('error', reject);
      r.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'psy_peers', params: [] }));
    });
    assert.match((await call({ 'X-Forwarded-For': '203.0.113.9' })).error?.message ?? '', /only available to local callers/);
    assert.match((await call({ 'CF-Connecting-IP': '127.0.0.1' })).error?.message ?? '', /only available to local callers/);
  } finally { server.close(); }
});
