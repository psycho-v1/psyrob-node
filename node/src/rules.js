// Governance rules in the node (DAG_SPEC.md section 17): the launch ceremony signatures, the network pause filter,
// the node version required by UpgradeRegistry, and the code swap of approved contract updates.
//
// The node reads EmergencyPause and UpgradeRegistry storage directly (one slot each) instead of calling them, because
// the pause filter runs for every transaction. The slots follow the contracts' storage layout (Sys.owed is slot 0);
// node/test/council.test.js checks them against the contracts' own views.

import { keccak256, recoverAddress } from '../../common/crypto.js';
import { bytesToHex, hexToBytes, bytesToBigint, utf8, concat } from '../../common/bytes.js';
import { readResourceText } from '../../common/resources.js';
import { ADDR, DEV_ACCOUNTS, PUBLIC_CHAIN_IDS, PROTOCOL_VERSION, versionNumber, TESTNET_NAME } from './params.js';

const word = (n) => { const b = new Uint8Array(32); let x = BigInt(n); for (let i = 31; i >= 0; i--) { b[i] = Number(x & 0xffn); x >>= 8n; } return b; };
const addrWord = (a) => { const b = new Uint8Array(32); b.set(a, 12); return b; };
const MASK64 = (1n << 64n) - 1n;

// EmergencyPause: mapping(address => Pause) pauses at slot 1; Pause = { uint8 by; uint64 at; uint64 until; ... }
const PAUSE_SLOT = 1n;
const NETWORK_PAUSE_KEY = keccak256(concat(addrWord(new Uint8Array(20)), word(PAUSE_SLOT)));
// UpgradeRegistry: uint32 requiredVersion at slot 4
const REQUIRED_VERSION_SLOT = word(4n);

/** Time until which the whole network is paused (0 = not paused). */
export function networkPausedUntil(view) {
  const w = view.getStorage(ADDR.emergencyPause, NETWORK_PAUSE_KEY);
  return Number((BigInt(w) >> 72n) & MASK64);
}

/** The node version UpgradeRegistry requires (a version number, 0 = none). */
export function requiredVersion(view) {
  return Number(BigInt(view.getStorage(ADDR.upgradeRegistry, REQUIRED_VERSION_SLOT)) & 0xffffffffn);
}

/** The protocol version this node implements (params.js PROTOCOL_VERSION), compared with requiredVersion. */
export const OWN_VERSION = versionNumber(PROTOCOL_VERSION);

// ---- protocol 10.1.0: audit F-05 (DAG_SPEC.md section 5.1)
// A chain block's whole mergeset had a 30 M gas budget, and at the old prices 30 M gas of bn254 multiplications took
// ~18 s to execute on the public node's CPU (ecrecover and blake2f ~10 s): longer than the 10 s block interval, so a
// miner paying ordinary fees could keep every node behind. From the first block whose selected parent requires
// protocol 10.1.0 or later (a council-approved node update), the budget is one block's gas limit and the four
// precompiles that were slower per gas than any ordinary EVM code cost more, so no workload takes more than ~25 % of
// the block interval (node/test/audit-v11.test.js measures it). Before that the old rules apply unchanged, so every
// block already on the chain replays to the same state.
export const F05_VERSION = versionNumber('10.1.0');
export const F05_MERGESET_GAS = 10_000_000n;
/** Gas prices that change (EVM param names of @ethereumjs/evm, by the EIP that defines them). */
export const F05_GAS_PARAMS = Object.freeze({
  1: { ecRecoverGas: 6000 }, // was 3000
  1679: { bn254MulGas: 18000, bn254PairingGas: 68000, bn254PairingWordGas: 51000, blake2RoundGas: 2 }, // were 6000, 45000, 34000, 1
});
/** Do the protocol 10.1.0 rules apply to a mergeset executed on this state (the state of its selected parent)? */
export const f05Active = (view) => requiredVersion(view) >= F05_VERSION;
/** The gas budget of a chain block's whole mergeset on this state. */
export const mergesetGasLimitAt = (view, p) => (f05Active(view) && F05_MERGESET_GAS < p.mergesetGasLimit ? F05_MERGESET_GAS : p.mergesetGasLimit);

// ---- protocol 10.2.0: audit PSY-NA-2026-1218, contract fixes (DAG_SPEC.md section 17.3)
// The dev council can approve node updates but not contract updates, and contract updates need Normal mode, which the
// network reaches at the earliest 90 days after genesis. Protocol 10.2.0 therefore puts the fixed code of seven system
// contracts in place itself: at the first block whose selected parent requires protocol 10.2.0 or later, before that
// block's transactions, every contract listed in genesis/protocol-10.2.0.json whose code still has `fromCodeHash`
// gets the new code (address, balance and storage stay; the new code only appends state). Earlier blocks replay
// unchanged. From then on a contract update of EmergencyPause or UpgradeRegistry, whose storage the node reads
// directly, is refused unless the new code reports the layout this node knows (audit NA-31).
export const P1020_VERSION = versionNumber('10.2.0');
/** Do the protocol 10.2.0 rules apply to a mergeset executed on this state (the state of its selected parent)? */
export const p1020Active = (view) => requiredVersion(view) >= P1020_VERSION;

// ---- protocol 10.3.0: audit PSY-NA-2026-1218 NA-30, DevCouncil (DAG_SPEC.md section 17.3)
// The same mechanism once more, for one contract the node otherwise never replaces: DevCouncil gets code in which a
// seat whose key change the other two seats cancelled waits 7 days before it can ask again. A one-time exception,
// decided by the owner on 26 December 2026 (docs/DECISIONS.md); `neverReplaceable` still keeps DevCouncil and the
// DevVesting contracts out of every contract update through UpgradeRegistry.
export const P1030_VERSION = versionNumber('10.3.0');
/** The protocol steps that put contract code in place, in order: [version number, file]. */
export const PROTOCOL_SWAP_STEPS = Object.freeze([[P1020_VERSION, 'genesis/protocol-10.2.0.json'], [P1030_VERSION, 'genesis/protocol-10.3.0.json']]);
const swapsCache = new Map();
/** The contract code one protocol step puts in place: [{ name, address, fromCodeHash, code, codeHash, abi }]. */
export function protocolSwaps(file = 'genesis/protocol-10.2.0.json') {
  if (!swapsCache.has(file)) {
    const j = JSON.parse(readResourceText(file));
    swapsCache.set(file, Object.entries(j.contracts).map(([name, c]) => {
      const code = hexToBytes(c.code.replace(/^0x/, ''));
      const codeHash = keccak256(code);
      if ('0x' + bytesToHex(codeHash) !== c.codeHash) throw new Error(`${file}: ${name} code does not match its hash`);
      return { name, address: hexToBytes(c.address.replace(/^0x/, '')), fromCodeHash: hexToBytes(c.fromCodeHash.replace(/^0x/, '')), code, codeHash, abi: c.abi };
    }));
  }
  return swapsCache.get(file);
}
/** The swaps of every protocol step in force on this state (the state of a mergeset's selected parent), in order. */
export function activeSwaps(view) {
  const v = requiredVersion(view);
  return PROTOCOL_SWAP_STEPS.filter(([n]) => v >= n).flatMap(([, f]) => protocolSwaps(f));
}
/** Every swap of every step, in order (for reading and decoding: the newest ABI of each contract wins). */
export const allSwaps = () => PROTOCOL_SWAP_STEPS.flatMap(([, f]) => protocolSwaps(f));
/** Contracts whose storage the node reads directly, and the storage layout (layoutVersion()) it reads them with. */
export const KNOWN_LAYOUTS = new Map([[bytesToHex(ADDR.emergencyPause), 1n], [bytesToHex(ADDR.upgradeRegistry), 1n]]);

const sel = (sig) => bytesToHex(keccak256(utf8(sig)).subarray(0, 4));
const DEV_VESTINGS = DEV_ACCOUNTS.map((a) => bytesToHex(ADDR[a.key]));
const ANY = new Set([bytesToHex(ADDR.governor), bytesToHex(ADDR.devCouncil), bytesToHex(ADDR.upgradeRegistry), bytesToHex(ADDR.emergencyPause)]);
const ONLY = new Map([
  ...DEV_VESTINGS.map((a) => [a, new Set([sel('release()')])]),
  [bytesToHex(ADDR.finalityCommittee), new Set([sel('commitBeacon(bytes32)'), sel('revealBeacon(uint256,bytes32)'),
    sel('reportEquivocation(uint256,uint256,bytes32,bytes32,bytes,bytes32,bytes32,bytes)')])],
]);

/**
 * Why `tx` may not run while the whole network is paused, or null. Allowed, with value 0: governance (Governor), the
 * council, upgrades, the pause itself, finality beacon and equivocation transactions, and DevVesting.release (the 12 %
 * keeps vesting and can be released; the Dev Account wallets cannot send it on, like everyone else).
 */
export function pauseSkip(view, tx, timestamp) {
  if (networkPausedUntil(view) <= timestamp) return null;
  if (tx.value !== 0n || tx.to.length === 0) return 'network paused';
  const to = bytesToHex(tx.to);
  if (ANY.has(to)) return null;
  const only = ONLY.get(to);
  if (only && tx.data.length >= 4 && only.has(bytesToHex(tx.data.subarray(0, 4)))) return null;
  return 'network paused';
}

/** Addresses whose code the node never replaces, whatever UpgradeRegistry says: the 12 % and the handover rule. */
export function neverReplaceable(addr) {
  const h = bytesToHex(addr);
  return DEV_VESTINGS.includes(h) || h === bytesToHex(ADDR.devCouncil);
}

// ---------------------------------------------------------------- launch ceremony

/** The part of the genesis config the three Dev Account holders sign (the start time is set when the genesis is built). */
export function launchBase(config) {
  const artifacts = '0x' + bytesToHex(keccak256(utf8(readResourceText('genesis/artifacts.json').replace(/\r\n/g, '\n'))));
  const base = {
    chainId: Number(config.chainId), target: String(config.target).toLowerCase(),
    devBeneficiaries: config.devBeneficiaries.map((a) => String(a).toLowerCase()), extra: String(config.extra ?? ''), artifacts,
    // the keys that sign bootstrap checkpoints are part of what the three seats sign, with their quorum
    ...(config.bootstrapSigners ? { bootstrapSigners: config.bootstrapSigners.map((a) => String(a).toLowerCase()) } : {}),
    ...(config.bootstrapQuorum !== undefined ? { bootstrapQuorum: Number(config.bootstrapQuorum) } : {}),
  };
  return { base, hash: '0x' + bytesToHex(keccak256(utf8(JSON.stringify(base)))) };
}

/** The text Dev Account holder `seat` (0..2) signs with the Dev Account wallet (personal_sign). */
export function launchMessage(config, seat, councilKey) {
  const { hash } = launchBase(config);
  return [
    `${TESTNET_NAME} launch ceremony`,
    `Chain ID: ${Number(config.chainId)}`,
    `Genesis base: ${hash}`,
    `Seat: ${DEV_ACCOUNTS[seat].label}`,
    `Dev Account wallet: ${String(config.devBeneficiaries[seat]).toLowerCase()}`,
    `Council key: ${String(councilKey).toLowerCase()}`,
    ...(config.bootstrapSigners ? [`Bootstrap finality signers: ${config.bootstrapSigners.map((a) => String(a).toLowerCase()).join(', ')}`] : []),
    ...(config.bootstrapQuorum !== undefined ? [`Bootstrap finality quorum: ${Number(config.bootstrapQuorum)} of ${config.bootstrapSigners?.length ?? '?'} signatures, at most 12 months`] : []),
    'By signing I take this seat on the dev council (DAG_SPEC.md section 17): powers only until 60 NGOs are first elected or 12 months have passed, then emergency pause only; no Treasury access; the 12 % is never paused or changed.',
  ].join('\n');
}

/** EIP-191 personal_sign digest. */
export function personalDigest(text) {
  const m = utf8(text);
  return keccak256(concat(utf8(`\x19Ethereum Signed Message:\n${m.length}`), m));
}

/** The signer of a 65-byte personal_sign signature (0x hex, v = 27/28 or 0/1), or null. */
export function personalSigner(text, sigHex) {
  try {
    const s = hexToBytes(String(sigHex).replace(/^0x/, ''));
    if (s.length !== 65) return null;
    const v = s[64] >= 27 ? s[64] - 27 : s[64];
    return '0x' + bytesToHex(recoverAddress(personalDigest(text), bytesToBigint(s.subarray(0, 32)), bytesToBigint(s.subarray(32, 64)), v));
  } catch { return null; }
}

/**
 * Check the launch ceremony of a genesis config: three council keys, each with a signature of its Dev Account wallet.
 * Required on the public chain IDs; a devnet may leave it out (its council then has no keys). Throws if wrong.
 */
export function verifyLaunch(config) {
  const keys = config.councilKeys, sigs = config.launchSignatures;
  if (!keys && !sigs) {
    if (PUBLIC_CHAIN_IDS.has(BigInt(config.chainId))) throw new Error('genesis: the launch ceremony signatures of the three Dev Accounts are missing');
    return false;
  }
  if (!Array.isArray(keys) || !Array.isArray(sigs) || keys.length !== 3 || sigs.length !== 3) throw new Error('genesis: councilKeys and launchSignatures must each list three entries');
  for (let i = 0; i < 3; i++) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(keys[i]))) throw new Error(`genesis: council key ${i + 1} is not an address`);
    const who = personalSigner(launchMessage(config, i, keys[i]), sigs[i]);
    if (!who || who !== String(config.devBeneficiaries[i]).toLowerCase()) throw new Error(`genesis: the launch signature of ${DEV_ACCOUNTS[i].label} does not match its wallet`);
  }
  return true;
}

