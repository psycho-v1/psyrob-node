// The explorer's address index (addressindex.js): the heights it lists match a full scan, a reorganisation of the
// selected chain is undone, heights older than the span are pruned, and a long first build yields to the event loop.

import test from 'node:test';
import assert from 'node:assert/strict';
import { AddressIndex, SPAN } from '../src/addressindex.js';

const bytes = (hex) => Uint8Array.from(Buffer.from(hex, 'hex'));
const addr = (n) => n.toString(16).padStart(40, '0');

/** A minimal chain: chain[h] -> chain block hash; each chain block accepts the transactions of one DAG block. */
function fakeChain() {
  const dag = new Map();
  const c = { chain: [null], dag: { get: (h) => dag.get(typeof h === 'string' ? h : Buffer.from(h).toString('hex')) }, tip: { chainHeight: 0 } };
  let serial = 0;
  c.add = (txs, at = c.chain.length) => {
    const id = (++serial).toString(16).padStart(8, '0');
    const body = { txs: txs.map(([from, to], i) => ({ hash: bytes(id + i.toString(16).padStart(8, '0')), from: bytes(addr(from)), to: to === null ? new Uint8Array(0) : bytes(addr(to)) })) };
    dag.set('d' + id, { body });
    const receipts = body.txs.map((t, i) => ({ block: 'd' + id, txHash: t.hash, contractAddress: to(txs[i]) === null ? bytes(addr(9000 + serial)) : null }));
    dag.set('c' + id, { receipts });
    c.chain.length = at;
    c.chain[at] = 'c' + id;
    c.tip.chainHeight = at;
    return id;
  };
  const to = (t) => t[1];
  return c;
}

/** Every height whose transactions touch `a`, by a full scan (the reference). */
function scan(c, a) {
  const out = [];
  for (let h = 1; h <= c.tip.chainHeight; h++) {
    const cb = c.dag.get(c.chain[h]);
    const hit = cb.receipts.some((r) => {
      const tx = c.dag.get(r.block).body.txs.find((t) => Buffer.from(t.hash).equals(Buffer.from(r.txHash)));
      return [tx.from, tx.to, r.contractAddress].some((x) => x?.length && Buffer.from(x).toString('hex') === a);
    });
    if (hit) out.push(h);
  }
  return out;
}

test('address index: same heights as a full scan, reorgs undone, contract creations listed', async () => {
  const c = fakeChain();
  for (let h = 1; h <= 300; h++) c.add([[h % 7, (h * 3) % 11], [h % 5, null]]);
  const ix = new AddressIndex(c);
  await ix.sync();
  for (let a = 0; a < 12; a++) assert.deepEqual(ix.of(addr(a)), scan(c, addr(a)), `address ${a}`);
  assert.deepEqual(ix.of('0x' + addr(9001)), [1], 'the created contract is listed at its block');
  // a reorganisation replaces the last 5 chain blocks with 3 others
  c.chain.length = 296;
  c.tip.chainHeight = 295;
  for (let h = 296; h <= 298; h++) c.add([[42, 43]], h);
  await ix.sync();
  for (const a of [0, 1, 2, 3, 4, 5, 6, 42, 43]) assert.deepEqual(ix.of(addr(a)), scan(c, addr(a)), `after the reorg, address ${a}`);
  assert.equal(ix.height, 298);
  // the chain got shorter without a new block at the old heights' place
  c.chain.length = 297;
  c.tip.chainHeight = 296;
  await ix.sync();
  assert.deepEqual(ix.of(addr(42)), [296]);
  assert.equal(ix.height, 296);
});

test('address index: the first build yields, and heights older than the span are pruned', async () => {
  const c = fakeChain();
  const n = SPAN + 12_000;
  for (let h = 1; h <= n; h++) c.add([[1, 2]]);
  const ix = new AddressIndex(c);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 0);
  await ix.sync();
  clearInterval(timer);
  assert.ok(ticks > 0, 'other work ran during the build');
  assert.equal(ix.of(addr(1))[0], n - SPAN + 1, 'only the last SPAN blocks');
  assert.equal(ix.of(addr(1)).length, SPAN);
  for (let h = 1; h <= 10_001; h++) c.add([[1, 2]]);
  await ix.sync();
  assert.equal(ix.of(addr(1)).at(-1), n + 10_001);
  assert.ok(ix.of(addr(1))[0] >= n + 10_001 - SPAN - 10_000, 'old heights were pruned');
  assert.ok(ix.of(addr(1)).length <= SPAN + 10_000);
});
