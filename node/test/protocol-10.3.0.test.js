// Protocol 10.3.0 (audit PSY-NA-2026-1218, NA-30): a council-approved node update puts new DevCouncil code in place at
// the first block whose selected parent requires 10.3.0, once, keeping the seats, keys and actions; afterwards a seat
// whose key change the other two seats cancelled waits 7 days before it can ask again. DevCouncil stays out of every
// contract update through UpgradeRegistry (neverReplaceable).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { testChain, key, mineOne } from './helpers.js';
import { signTx } from '../src/tx.js';
import { ADDR, PROTOCOL_VERSION, versionNumber } from '../src/params.js';
import { contract } from '../../common/abicodec.js';
import { keccak256, signDigest } from '../../common/crypto.js';
import { bytesToHex, bigintToFixed, concat } from '../../common/bytes.js';
import { artifacts } from '../src/genesis.js';
import { contractCall } from '../src/evm.js';
import { launchMessage, personalDigest, requiredVersion, protocolSwaps, neverReplaceable, P1030_VERSION, OWN_VERSION } from '../src/rules.js';

const FILE = 'genesis/protocol-10.3.0.json';
const A = artifacts();
const [DC] = protocolSwaps(FILE);
const C = { DevCouncil: contract(DC.abi, keccak256), UpgradeRegistry: contract(A.UpgradeRegistry.abi, keccak256) };
const hex = (a) => '0x' + bytesToHex(a);
const PSY = 10n ** 18n;
const devs = [key(31), key(32), key(33)];
const council = [key(41), key(42), key(43)];
const REQUIRED_SLOT = (() => { const b = new Uint8Array(32); b[31] = 4; return b; })();

function personalSign(text, sk) {
  const s = signDigest(personalDigest(text), sk);
  return hex(concat(bigintToFixed(s.r, 32), bigintToFixed(s.s, 32), Uint8Array.of(27 + s.recovery)));
}

function launchConfig(chainId = 1337) {
  const config = { chainId, target: '0x' + ((1n << 256n) / 4n).toString(16), devBeneficiaries: devs.map((d) => hex(d.addr)), extra: 'PSYROB 10.3.0 test' };
  config.councilKeys = council.map((k) => hex(k.addr));
  config.launchSignatures = devs.map((d, i) => personalSign(launchMessage(config, i, config.councilKeys[i]), d.sk));
  return config;
}

test('10.3.0: the swap file replaces DevCouncil only, with the code built from this commit', () => {
  assert.equal(PROTOCOL_VERSION, '10.3.0');
  assert.equal(OWN_VERSION, P1030_VERSION);
  const j = JSON.parse(fs.readFileSync(new URL('../../' + FILE, import.meta.url)));
  assert.equal(j.version, '10.3.0');
  assert.deepEqual(Object.keys(j.contracts), ['DevCouncil']);
  assert.equal(hex(DC.address), hex(ADDR.devCouncil));
  assert.ok(neverReplaceable(ADDR.devCouncil), 'still out of reach of contract updates');
  const out = new URL('../../contracts/out/DevCouncil.sol/DevCouncil.json', import.meta.url);
  if (fs.existsSync(out)) assert.equal(JSON.parse(fs.readFileSync(out)).deployedBytecode.object, hex(DC.code), 'rebuild differs');
});

test('10.3.0: approved by the council, DevCouncil gets the new code once; a cancelled key change then waits 7 days', { timeout: 300_000 }, async () => {
  const t = await testChain({ config: launchConfig(), params: { poolCap: 360_000_000_000n * PSY, maxSupply: 10n ** 30n } });
  const nonces = new Map();
  const mine = async (who, n = 1) => { for (let i = 0; i < n; i++) { t.advance(10); await mineOne(t, who); await t.chain.readAtTip((v) => t.mempool.prune(v)); } };
  const send = async (from, to, data) => {
    const k = hex(from.addr);
    const n = nonces.get(k) ?? (await t.chain.readAtTip((v) => v.getAccount(from.addr).nonce));
    nonces.set(k, n + 1n);
    const tx = signTx({ type: 2, nonce: n, to, data, value: 0n, gasLimit: 3_000_000n, maxFee: 20_000_000_000n, maxPriorityFee: 0n }, from.sk, t.params);
    await t.chain.readAtTip((view, ctx) => t.mempool.add(tx.raw, view, ctx.baseFee, ctx.timestamp));
    return tx;
  };
  const flush = async (who) => { for (let i = 0; i < 10 && t.mempool.size > 0; i++) await mine(who); await mine(who); };
  const call = (name, to, fn, args = [], caller) => t.chain.readAtTip(async (view, ctx) =>
    contractCall(view, t.params, ctx, { to, data: C[name].encode(fn, args), commit: false, ...(caller ? { caller } : {}) }));
  const read = async (name, to, fn, args = []) => { const r = await call(name, to, fn, args); assert.ok(r.status, `${name}.${fn}: ${r.reason}`); return C[name].decode(fn, r.returnValue, args.length); };
  const codeHash = () => t.chain.readAtTip((v) => hex(v.getAccount(ADDR.devCouncil).codeHash));

  // the live network: 10.2.0 in force
  await t.chain.readAtTip(async (v) => { v.setStorage(ADDR.upgradeRegistry, REQUIRED_SLOT, BigInt(versionNumber('10.2.0'))); t.chain.state.commit(v); });
  await mine(council[1], 2);
  await mine(council[0], 2);
  for (const d of [...devs, council[2]]) await mine(d, 2); // gas for the Dev Account wallets and the third key (paid when the next chain block merges them)
  await mine(council[0]);
  assert.equal(await codeHash(), hex(DC.fromCodeHash), 'the genesis DevCouncil is the code replaced');
  const keysBefore = await read('DevCouncil', ADDR.devCouncil, 'keys');
  // before 10.3.0: a cancelled request can be asked again at once (NA-30)
  const thief = key(77).addr;
  await send(devs[0], ADDR.devCouncil, C.DevCouncil.encode('requestKeyChange', [0n, hex(thief)]));
  await flush(council[0]);
  await send(council[1], ADDR.devCouncil, C.DevCouncil.encode('cancelKeyChange', [0n]));
  await send(council[2], ADDR.devCouncil, C.DevCouncil.encode('cancelKeyChange', [0n]));
  await flush(council[0]);
  assert.ok((await call('DevCouncil', ADDR.devCouncil, 'requestKeyChange', [0n, hex(thief)], devs[0].addr)).status, 'old code: no wait');

  // the council approves node plan 10.3.0
  const planId = await read('UpgradeRegistry', ADDR.upgradeRegistry, 'planCount');
  await send(council[0], ADDR.upgradeRegistry, C.UpgradeRegistry.encode('submit', [1n, '0x' + '00'.repeat(20), '0x' + '00'.repeat(20), BigInt(versionNumber('10.3.0')), '0x' + '01'.repeat(20), hex(keccak256(Uint8Array.of(3))), '11.6.0: NA-30']));
  await flush(council[0]);
  const id = await read('DevCouncil', ADDR.devCouncil, 'actionCount');
  await send(council[0], ADDR.devCouncil, C.DevCouncil.encode('propose', [0n, '0x' + '00'.repeat(20), '0x' + '00'.repeat(32), planId]));
  await flush(council[0]);
  await send(council[1], ADDR.devCouncil, C.DevCouncil.encode('approve', [id]));
  await flush(council[0]);
  assert.equal(Number((await read('UpgradeRegistry', ADDR.upgradeRegistry, 'getPlan', [planId])).state), 1, 'approved');
  t.advance(7 * 86400);
  await mine(council[0]); // brings 10.3.0 into force
  assert.equal(await t.chain.readAtTip((v) => requiredVersion(v)), versionNumber('10.3.0'));
  assert.equal(await codeHash(), hex(DC.fromCodeHash), 'not yet in the block that brings 10.3.0 into force');
  await mine(council[0]); // the first block under 10.3.0
  assert.equal(await codeHash(), hex(DC.codeHash), 'new code');
  // seats, keys and actions stay
  assert.deepEqual(await read('DevCouncil', ADDR.devCouncil, 'keys'), keysBefore);
  assert.equal(await read('DevCouncil', ADDR.devCouncil, 'actionCount'), id + 1n);
  assert.equal(await read('DevCouncil', ADDR.devCouncil, 'KEY_RETRY_DELAY'), 7n * 86400n);

  // under the new code: a cancelled request waits 7 days
  await send(devs[0], ADDR.devCouncil, C.DevCouncil.encode('requestKeyChange', [0n, hex(thief)]));
  await flush(council[0]);
  await send(council[1], ADDR.devCouncil, C.DevCouncil.encode('cancelKeyChange', [0n]));
  await send(council[2], ADDR.devCouncil, C.DevCouncil.encode('cancelKeyChange', [0n]));
  await flush(council[0]);
  const after = await read('DevCouncil', ADDR.devCouncil, 'keyRequestAfter', [0n]);
  assert.ok(after > 0n);
  const again = await call('DevCouncil', ADDR.devCouncil, 'requestKeyChange', [0n, hex(thief)], devs[0].addr);
  assert.equal(again.status, 0, 'asking again at once is refused');
  t.advance(7 * 86400);
  await mine(council[0]);
  assert.ok((await call('DevCouncil', ADDR.devCouncil, 'requestKeyChange', [0n, hex(thief)], devs[0].addr)).status, 'allowed after 7 days');
  // once: later blocks leave the code alone
  await mine(council[0], 2);
  assert.equal(await codeHash(), hex(DC.codeHash));
});
