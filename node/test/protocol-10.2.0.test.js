// Protocol 10.2.0 (audit PSY-NA-2026-1218): a council-approved node update puts the fixed contract code in place at the
// first block whose selected parent requires 10.2.0, once, keeping address, balance and storage; afterwards a contract
// update of EmergencyPause or UpgradeRegistry must keep the storage layout the node reads (NA-31).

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
import { launchMessage, personalDigest, requiredVersion, protocolSwaps, p1020Active, P1020_VERSION, OWN_VERSION } from '../src/rules.js';

const A = artifacts();
const SW = Object.fromEntries(protocolSwaps().map((s) => [s.name, s]));
const C = {
  ...Object.fromEntries(['DevCouncil', 'UpgradeRegistry'].map((n) => [n, contract(A[n].abi, keccak256)])),
  Treasury: contract(SW.Treasury.abi, keccak256), Governor: contract(SW.Governor.abi, keccak256), EmergencyPause: contract(SW.EmergencyPause.abi, keccak256),
};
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
  const config = { chainId, target: '0x' + ((1n << 256n) / 4n).toString(16), devBeneficiaries: devs.map((d) => hex(d.addr)), extra: 'PSYROB 10.2.0 test' };
  config.councilKeys = council.map((k) => hex(k.addr));
  config.launchSignatures = devs.map((d, i) => personalSign(launchMessage(config, i, config.councilKeys[i]), d.sk));
  return config;
}

async function harness() {
  const t = await testChain({ config: launchConfig(), params: { poolCap: 360_000_000_000n * PSY, maxSupply: 10n ** 30n } });
  const nonces = new Map();
  const mine = async (who, n = 1) => { for (let i = 0; i < n; i++) { t.advance(10); await mineOne(t, who); await t.chain.readAtTip((v) => t.mempool.prune(v)); } };
  const send = async (from, to, data, value = 0n, gasLimit = 3_000_000n) => {
    const k = hex(from.addr);
    const n = nonces.get(k) ?? (await t.chain.readAtTip((v) => v.getAccount(from.addr).nonce));
    nonces.set(k, n + 1n);
    const tx = signTx({ type: 2, nonce: n, to, data, value, gasLimit, maxFee: 20_000_000_000n, maxPriorityFee: 0n }, from.sk, t.params);
    await t.chain.readAtTip((view, ctx) => t.mempool.add(tx.raw, view, ctx.baseFee, ctx.timestamp));
    return tx;
  };
  const flush = async (who) => { for (let i = 0; i < 10 && t.mempool.size > 0; i++) await mine(who); await mine(who); };
  const read = (name, to, fn, args = []) => t.chain.readAtTip(async (view, ctx) => {
    const r = await contractCall(view, t.params, ctx, { to, data: C[name].encode(fn, args), commit: false });
    assert.ok(r.status, `${name}.${fn} reverted: ${r.reason}`);
    return C[name].decode(fn, r.returnValue, args.length);
  });
  const codeHash = (addr) => t.chain.readAtTip((v) => hex(v.getAccount(addr).codeHash));
  return { t, mine, send, flush, read, codeHash };
}

test('10.2.0: the swap file matches the contracts it replaces and the build', () => {
  assert.ok(versionNumber(PROTOCOL_VERSION) >= P1020_VERSION, 'this node implements 10.2.0');
  assert.ok(OWN_VERSION >= P1020_VERSION);
  const j = JSON.parse(fs.readFileSync(new URL('../../genesis/protocol-10.2.0.json', import.meta.url)));
  assert.equal(j.version, '10.2.0');
  assert.deepEqual(Object.keys(j.contracts).sort(), ['EmergencyPause', 'FinalityCommittee', 'Governor', 'NGORewards', 'RoleElection', 'Treasury', 'UpgradeRegistry']);
  for (const s of protocolSwaps()) {
    assert.ok(s.code.length > 0 && s.code.length <= 24_576, `${s.name} size`);
    // the code built from this commit, when contracts/out is there (it is not in release archives)
    const out = new URL(`../../contracts/out/${s.name}.sol/${s.name}.json`, import.meta.url);
    if (fs.existsSync(out)) assert.equal(JSON.parse(fs.readFileSync(out)).deployedBytecode.object, hex(s.code), `${s.name}: rebuild differs`);
  }
});

test('10.2.0: approved by the council, the fixed code is put in place once, at the block after the one that brings it into force', { timeout: 300_000 }, async () => {
  const { t, mine, send, flush, read, codeHash } = await harness();
  const genesisHashes = {};
  for (const s of protocolSwaps()) {
    genesisHashes[s.name] = await codeHash(s.address);
    assert.equal(genesisHashes[s.name], hex(s.fromCodeHash), `${s.name}: the genesis code is the code it replaces`);
  }
  // the live network requires 10.1.0 (plan 0, 17 November 2026)
  await t.chain.readAtTip(async (v) => { v.setStorage(ADDR.upgradeRegistry, REQUIRED_SLOT, BigInt(versionNumber('10.1.0'))); t.chain.state.commit(v); });
  await mine(council[1], 2); // gas money for the council keys
  await mine(council[0], 2);
  const treasuryBefore = await t.chain.readAtTip((v) => v.getAccount(ADDR.treasury).balance);
  // the council submits and approves the node plan: 2 of 3 council keys
  const planId = await read('UpgradeRegistry', ADDR.upgradeRegistry, 'planCount');
  await send(council[0], ADDR.upgradeRegistry, C.UpgradeRegistry.encode('submit', [1n, '0x' + '00'.repeat(20), '0x' + '00'.repeat(20), BigInt(versionNumber('10.2.0')), '0x' + '01'.repeat(20), hex(keccak256(Uint8Array.of(2))), '11.5.0: audit PSY-NA-2026-1218 contract fixes']));
  await flush(council[0]);
  const id = await read('DevCouncil', ADDR.devCouncil, 'actionCount');
  await send(council[0], ADDR.devCouncil, C.DevCouncil.encode('propose', [0n, '0x' + '00'.repeat(20), '0x' + '00'.repeat(32), planId]));
  await flush(council[0]);
  await send(council[1], ADDR.devCouncil, C.DevCouncil.encode('approve', [id]));
  await flush(council[0]);
  const plan = await read('UpgradeRegistry', ADDR.upgradeRegistry, 'getPlan', [planId]);
  assert.equal(Number(plan.state), 1, 'approved by the council');
  // before the timelock nothing changes
  for (const s of protocolSwaps()) assert.equal(await codeHash(s.address), genesisHashes[s.name]);
  t.advance(7 * 86400);
  await mine(council[0]); // brings 10.2.0 into force in its system calls
  assert.equal(await t.chain.readAtTip((v) => requiredVersion(v)), versionNumber('10.2.0'));
  for (const s of protocolSwaps()) assert.equal(await codeHash(s.address), genesisHashes[s.name], `${s.name}: not yet in the block that brings 10.2.0 into force`);
  assert.equal(await t.chain.readAtTip((v) => p1020Active(v)), true);
  await mine(council[0]); // the first block under 10.2.0
  for (const s of protocolSwaps()) assert.equal(await codeHash(s.address), hex(s.codeHash), `${s.name}: new code`);
  // address, balance and storage stay: the Treasury still holds its PSY (plus nothing spent), the Governor its count
  const treasuryAfter = await t.chain.readAtTip((v) => v.getAccount(ADDR.treasury).balance);
  assert.equal(treasuryAfter, treasuryBefore);
  assert.equal(await read('Treasury', ADDR.treasury, 'available'), treasuryAfter);
  assert.equal(await read('Treasury', ADDR.treasury, 'totalSpent'), 0n);
  assert.equal(await read('Governor', ADDR.governor, 'proposalCount'), 0n);
  assert.equal(await read('Governor', ADDR.governor, 'EXECUTION_WINDOW'), 30n * 86400n);
  assert.equal(await read('EmergencyPause', ADDR.emergencyPause, 'layoutVersion'), 1n);
  assert.equal(await read('EmergencyPause', ADDR.emergencyPause, 'COUNCIL_PRE_HANDOVER_COOLDOWN'), 23n * 86400n);
  assert.equal((await read('UpgradeRegistry', ADDR.upgradeRegistry, 'getPlan', [planId])).version, BigInt(versionNumber('10.2.0')), 'the registry keeps its plans');
  // once: later blocks leave the code alone, and nothing else changes code
  await mine(council[0], 3);
  for (const s of protocolSwaps()) assert.equal(await codeHash(s.address), hex(s.codeHash));
});

test('10.2.0 (NA-31): a contract update of EmergencyPause must keep the storage layout the node reads', { timeout: 300_000 }, async () => {
  const { t, mine, send, flush, read, codeHash } = await harness();
  await t.chain.readAtTip(async (v) => { v.setStorage(ADDR.upgradeRegistry, REQUIRED_SLOT, BigInt(versionNumber('10.2.0'))); t.chain.state.commit(v); });
  await mine(council[0], 2);
  const epHash = await codeHash(ADDR.emergencyPause);
  assert.equal(epHash, hex(SW.EmergencyPause.codeHash));
  // new code without layoutVersion(): a contract that returns 42 to every call... except it returns 42 for layoutVersion too
  const deploy = async (runtime) => {
    const init = concat(Uint8Array.from([0x60, runtime.length, 0x60, 0x0c, 0x60, 0x00, 0x39, 0x60, runtime.length, 0x60, 0x00, 0xf3]), runtime);
    const tx = await send(council[0], new Uint8Array(0), init, 0n, 200_000n);
    await flush(council[0]);
    for (let h = t.chain.tip.chainHeight; h > 0; h--) for (const r of t.chain.dag.get(t.chain.chain[h]).receipts ?? []) if (bytesToHex(r.txHash) === bytesToHex(tx.hash)) return { addr: r.contractAddress, runtime };
    throw new Error('not deployed');
  };
  const returns = (n) => Uint8Array.from(Buffer.from(`60${n.toString(16).padStart(2, '0')}60005260206000f3`, 'hex'));
  const wrong = await deploy(returns(42)); // layoutVersion() would be 42
  const right = await deploy(returns(1)); // reports layout 1 (a stand-in for a correct new EmergencyPause)
  const approveUpdate = async (impl) => {
    const planId = await read('UpgradeRegistry', ADDR.upgradeRegistry, 'planCount');
    await send(council[0], ADDR.upgradeRegistry, C.UpgradeRegistry.encode('submit', [0n, hex(ADDR.emergencyPause), hex(impl.addr), 0n, '0x' + '00'.repeat(20), '0x' + '00'.repeat(32), 'update']));
    await flush(council[0]);
    // stand-in for the DAO, as in council.test.js: the council marked retired, then the Governor approves
    await t.chain.readAtTip(async (v, ctx) => {
      const slot = new Uint8Array(32); slot[31] = 11;
      v.setStorage(ADDR.devCouncil, slot, 1n | (BigInt(ctx.timestamp) << 8n));
      const r = await contractCall(v, t.params, ctx, { caller: ADDR.governor, to: ADDR.upgradeRegistry, data: C.UpgradeRegistry.encode('approve', [planId]) });
      assert.ok(r.status, r.reason);
      t.chain.state.commit(v);
    });
    t.advance(7 * 86400);
    await mine(council[0], 2);
    return read('UpgradeRegistry', ADDR.upgradeRegistry, 'getPlan', [planId]);
  };
  const p1 = await approveUpdate(wrong);
  assert.equal(await codeHash(ADDR.emergencyPause), epHash, 'refused: layout 42 is not the one the node reads');
  assert.equal(Number(p1.state), 4, 'reported as failed (FAILED)');
  const p2 = await approveUpdate(right);
  assert.equal(Number(p2.state), 2, 'activated');
  assert.equal(await codeHash(ADDR.emergencyPause), hex(keccak256(right.runtime)));
});
