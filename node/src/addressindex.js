// Which chain blocks touch an address, for the explorer's address pages and CSV export. Without it, every address
// request walked up to 50,000 chain blocks, and each old block is read back from the cold store (about 35 s for one CSV
// export on the live chain), so crawlers asking for many addresses kept the node busy until /health timed out.
//
// The index keeps, per address (lower-case hex without 0x), the ascending chain heights of the blocks whose accepted
// transactions were sent from it, sent to it or created it. It covers the last SPAN chain blocks below the tip: the
// first build reads them once, in steps that yield to the event loop, and later calls read only the new chain blocks.
// A reorganisation of the selected chain is undone by dropping the heights above the fork (found among the last
// WINDOW chain blocks; a deeper one rebuilds the index). A height is only a hint: callers still read the block and
// match the transactions, so a stale entry costs one block read and never shows a wrong transaction.

import { bytesToHex } from '../../common/bytes.js';

export const SPAN = 50_000; // chain blocks covered below the tip (the CSV export's reach)
const WINDOW = 2_000; // chain blocks whose hashes and addresses are remembered for reorg detection
const STEP = 200; // chain blocks per step of the first build, between yields
const PRUNE_EVERY = 10_000; // drop heights that fell out of the span once this many new blocks came in

const hexOf = (b) => (typeof b === 'string' ? b : bytesToHex(b));

export class AddressIndex {
  constructor(chain) {
    this.chain = chain;
    this.running = null;
    this.reset();
  }

  reset() {
    this.heights = new Map(); // address hex -> ascending chain heights
    this.base = Math.max(0, this.chain.tip.chainHeight - SPAN); // lowest height indexed
    this.height = this.base; // last chain height indexed
    this.hashes = new Map(); // chain height -> hash (last WINDOW)
    this.touched = new Map(); // chain height -> addresses it added a height to (last WINDOW)
  }

  /** Bring the index up to the tip: yields between steps, so a long first build never stalls the node. Concurrent
   *  callers share one run. Resolves once the index reaches the tip as it is when the run ends. */
  sync() {
    if (this.running) return this.running;
    if (this.chain.tip.chainHeight - this.height <= STEP) { this.step(Infinity); return Promise.resolve(this); }
    this.running = (async () => {
      try {
        while (this.chain.tip.chainHeight - this.height > STEP) {
          this.step(STEP);
          await new Promise((r) => setImmediate(r));
        }
        this.step(Infinity);
        return this;
      } finally { this.running = null; }
    })();
    return this.running;
  }

  /** Index up to `max` more chain blocks, synchronously. */
  step(max) {
    const c = this.chain;
    if (this.height > this.base && c.chain[this.height] !== this.hashes.get(this.height)) {
      let fork = this.height;
      while (fork > this.base && this.hashes.has(fork) && c.chain[fork] !== this.hashes.get(fork)) fork--;
      if (fork > this.base && !this.hashes.has(fork)) this.reset();
      else this._dropAbove(fork);
    }
    const tip = c.tip.chainHeight;
    if (tip < this.height) this._dropAbove(tip);
    const end = Math.min(tip, this.height + max);
    for (let x = this.height + 1; x <= end; x++) {
      this._add(x);
      this.hashes.set(x, c.chain[x]);
      this.hashes.delete(x - WINDOW);
      this.touched.delete(x - WINDOW);
      this.height = x;
    }
    if (this.height - this.base > SPAN + PRUNE_EVERY) this._prune(this.height - SPAN);
  }

  /** Chain heights with transactions of `addr` (lower-case hex, with or without 0x), ascending. Do not change it. */
  of(addr) { return this.heights.get(addr.startsWith('0x') ? addr.slice(2) : addr) ?? []; }

  _add(x) {
    const c = this.chain, cb = c.chain[x] && c.dag.get(c.chain[x]);
    if (!cb?.receipts?.length) return;
    const seen = new Set(), bodies = new Map(); // DAG block hash -> Map(tx hash hex -> tx)
    for (const r of cb.receipts) {
      const bh = hexOf(r.block);
      let txs = bodies.get(bh);
      if (!txs) bodies.set(bh, (txs = new Map(c.dag.get(r.block).body.txs.map((t) => [bytesToHex(t.hash), t]))));
      const tx = txs.get(bytesToHex(r.txHash));
      if (!tx) continue;
      seen.add(bytesToHex(tx.from));
      if (tx.to.length) seen.add(bytesToHex(tx.to));
      if (r.contractAddress?.length) seen.add(bytesToHex(r.contractAddress));
    }
    for (const a of seen) {
      let list = this.heights.get(a);
      if (!list) this.heights.set(a, (list = []));
      if (list.at(-1) !== x) list.push(x);
    }
    this.touched.set(x, [...seen]);
  }

  _dropAbove(h) {
    for (let x = this.height; x > h; x--) {
      for (const a of this.touched.get(x) ?? []) {
        const list = this.heights.get(a);
        if (!list) continue;
        while (list.length && list.at(-1) > h) list.pop();
        if (!list.length) this.heights.delete(a);
      }
      this.touched.delete(x);
      this.hashes.delete(x);
    }
    this.height = Math.max(h, this.base);
  }

  _prune(base) {
    for (const [a, list] of this.heights) {
      let i = 0;
      while (i < list.length && list[i] < base) i++;
      if (i === list.length) this.heights.delete(a);
      else if (i) list.splice(0, i);
    }
    this.base = base;
  }
}
