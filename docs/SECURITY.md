# PSYROB security analysis

Design analyses the specification refers to (`docs/dag/DAG_SPEC.md`), and the risks that remain. Source ids in
brackets refer to `docs/research/bibliography.json`.

## 1. Role-election tie draw: how much can it be biased?

**Rule** (`RoleElection`):
- **Recording the tie:** when voting closes, the node's system call records any tie at the first chain block after the
  close (chain height `t`). Nobody chooses that moment.
- **The seed:** the committee's randomness beacon (section 3); if nobody reveals, the hash of the first finalised
  checkpoint at or after height `t + 30`, mixed with the round ID and the role.
- **The winner:** `tied[seed mod count]`, with the tied candidates sorted by address.
- **Fallback:** only if no checkpoint at that height is finalised within 8,640 blocks (about 24 h), the seed falls back
  once to the hash of a chain block 30 blocks after the fallback.

The seed does not exist when voting closes, and nobody chooses which block supplies it. The draw runs exactly once.

**What a miner can do with the checkpoint source: withhold.** A miner whose block would become the chain block at the
seed height learns the outcome before publishing it (the round ID and role are public). If the outcome is unwelcome, it
can throw the block away and hope the next block at that height gives a better one. Let `α` be the probability that
the attacker produces the chain block at that height (about its share of the hash rate; a little more in a DAG, where a
parallel block at the same height can win the selected-parent tie-break). Let `n` be the number of tied candidates.
Each withholding is a fresh coin, so the favoured candidate wins with probability

`P = 1 / (n − α(n − 1))`, instead of `1/n`.

| α (attacker's share) | n = 2 | n = 3 |
|---|---|---|
| 10 % | 52.6 % (fair 50 %) | 35.7 % (fair 33.3 %) |
| 30 % | 58.8 % | 41.7 % |
| 50 % | 66.7 % | 50.0 % |

Every withheld block costs the attacker that block's reward and fees, and the attempt shows up as a missing block at a
known height.

**Why the checkpoint source limits it:**
1. The seed height is fixed when the tie is recorded, 30 blocks ahead. Nobody can wait for a convenient block, and it
   cannot be re-rolled after the draw, because the draw runs once and the node runs it in the first block where the
   seed exists.
2. Only a finalised checkpoint counts. Once it is final, a reorganisation cannot replace the seed block, so a miner
   cannot rewrite history to change an outcome that is already known.
3. The committee cannot choose the outcome. It can only refuse to finalise. To force the fallback, at least 7 of 21
   members (a blocking minority) must stall finality for 24 hours in public. That buys one re-roll, at the cost of
   their committee rewards and an obvious stall.

## 2. Committee draw: seed sources and remaining bias

**Rotations (every committee after the first)** are seeded by the committee's randomness beacon (section 3). Only if
nobody reveals do they fall back to the hash of the first finalised checkpoint at or after 30 blocks later, mixed with
the epoch; for that fallback the analysis of section 1 applies:
- The candidates, weights and operators are frozen before the seed exists, so nobody can grind them against a known
  seed.
- The only influence is a miner withholding the checkpoint block.
- Forcing the one-shot fallback takes a blocking minority of 7 members stalling finality for 8 hours in public.

**The first committee** cannot use the beacon or a committee checkpoint: no committee exists before it. The options
considered:

| Option | Remaining bias | Verdict |
|---|---|---|
| Hash of the block just before the seal | The sealing block's miner knows and can withhold; candidates could also adjust after seeing it | rejected |
| Commit-reveal among bonded candidates (RANDAO) [randao] | The last revealer can abort; several colluding candidates gain one bit each; needs extra rounds and bonds | rejected: more bias with colluding candidates, more machinery |
| Several block hashes combined | The miner of the last block still decides the result | no gain |
| Verifiable delay function | Unbiasable, but needs an EVM precompile that does not exist here | not available |
| **Hash of the chain block 30 blocks after the freeze (chosen)** | Withholding by the miner of that one block | least biasable option available |

**Remaining bias of the first committee:**
- **Effect:** for any outcome the attacker wants (for example "I get at least 3 seats") with fair probability `p`,
  withholding raises it to `p / (1 − α(1 − p))`, where `α` is its share of the hash rate. Example: α = 30 % and
  p = 20 % gives 26.3 %.
- **Cost:** every withheld block costs that block's reward.
- **Bounds:** at most 3 seats per declared operator; NGO seats only for elected NGOs; the candidate list is fixed before
  the seed exists; the first committee serves one epoch, and every later one is seeded by the beacon.

## 3. The randomness beacon

Every bonded address may commit to the top of a hash onion, `keccak^N(secret)` (the node derives the secret from the
signer key and commits automatically; N = 4,096). When a draw needs a seed (the committee freeze, or a role-election
tie) a beacon round opens. For 60 chain blocks the members of the committee then signing reveal the next layer of their
onion; the round's mix is the hash of all reveals, and the draw is sealed from it. Only commitments made before the
round opened count.

- **What it removes:** the miner of a seed block has no influence.
- **What remains:** a member can see earlier reveals and stay silent, choosing between two outcomes; k colluding
  members choose among up to 2^k. Silence is visible on chain and costs the member that epoch's committee reward
  (`missedReveal`). Because layers are fixed by the commitment, no member can choose a value, only withhold one. This is
  the known last-revealer limit of commit-reveal [randhound17]; removing it needs threshold signatures or a verifiable
  delay function [vdf18], neither available as an EVM precompile here.
- **Fallback:** if nobody reveals, or no committee exists yet (the first committee), sections 1 and 2 apply.
- **Cost:** one commit transaction per member every 4,096 rounds, and one reveal per round (about one a week, plus role
  ties). Members need a little PSY for gas.

Sources (known from earlier reading, not re-read in full): [randhound17] E. Syta et al., "Scalable Bias-Resistant
Distributed Randomness", IEEE S&P 2017; [vdf18] D. Boneh, J. Bonneau, B. Bünz, B. Fisch, "Verifiable Delay
Functions", CRYPTO 2018.

## 4. Open risks and limits

1. **No independent audit.** An independent third-party audit is required before a mainnet.
2. **Token-weighted voting concentrates power** [fritsch24], [feichtinger23]; approval voting is not proportional
   [aziz17].
3. **Sybil limits:** per-address caps cannot detect one operator with many addresses [sybil02]. The voucher cap raises
   the cost of placing many NGOs but does not identify operators; the legal identity of an NGO is checked off-chain by
   challengers (docs/RISK_REVIEW.md 3.2).
4. **CPU mining invites botnets** [botcoin14], [cryptominer19].
5. **Bootstrap finality** rests on three keys that are, for now, on one server (DAG_SPEC.md section 9.1).
6. **No historical state** (RPC answers state queries for the latest block only). A restart used to replay the whole
   block log (audit F-08: 269,204 blocks took 99 minutes on 3 December 2026); since 11.3.0 the node starts from its
   latest snapshot and replays only the blocks stored after it (DAG_SPEC.md section 18, "Start and sync"). The first
   start of 11.3.0, `--full-replay` and any snapshot that does not match still replay everything.
7. **The BNB volunteer fund is not deployed.** Each committee handover must be relayed to BNB Chain by someone (any
   party can relay; the contract checks the signatures). The node signs fund transfer records but does not yet build or
   sign the committee handover (audit F-14): that signer must exist before the fund is deployed.
8. **Server resources:** the server running the public node has 16 GB of memory (3.3 GB until 10 November 2026)
   shared with other services, and it is the only public node (audit F-10).
9. **Capture of the first election** by a party with a large share of the hash rate is made slower, visible and
   costlier, not impossible (docs/RISK_REVIEW.md 3.7).
10. At each NGO term boundary the elected count is 0 until the main round is finalised, so the mode shows Interim
    briefly, and committee and governance pause. A role-election round due at that moment opens once Normal mode
    returns.
11. A member's node signs every FundApprovals record automatically, so control of the Governor implies control of fund
    approvals. That is the design (the fund follows governance), with the BNB-side multisig and timelock as the brake.
12. Miners can move timestamps within the ±120 s drift; epochs depend on `block.timestamp`, so epoch boundaries can
    shift by up to that much.

## 5. v11 audit (BASE-F 2.0, commit 2789047): status of the open findings

Fixed in 11.1.0: F-01 (incremental state root), F-03 (`eth_call` off the chain lock), F-04 (merge-depth check before
GHOSTDAG), F-06 (per-peer requests), F-13 (test), I-4; F-05 is mitigated there by the template gas policy and fixed
by protocol 10.1.0 (node 11.2.0, in force since 17 November 2026). Fixed in 11.3.0: F-08 (start-up snapshots).

| ID | Status | Reason |
|---|---|---|
| F-02 | Accepted testnet risk (owner decision) | The bootstrap finality, miner and release keys stay on one host for the testnet; they move to separate machines and holders before a mainnet. |
| F-07 | Accepted testnet risk (owner decision) | Chain ID 87870 and the v10 keys are kept; the replay warning above and on every explorer page stays. |
| F-09 | Accepted testnet risk (owner decision) | The 2-of-3 dev council approves node updates and can pause until the NGO handover, as specified. |
| F-05 | Fixed in protocol 10.1.0, in force since 17 November 2026 21:22 UTC (council node update, plan 0) | Mergeset budget 10 M gas and four precompiles repriced (DAG_SPEC.md 5.1): the worst full mergeset 17 s -> 2.4 s; before the update was in force only the template policy of 11.1.0 applied. |
| F-08 | Fixed in 11.3.0 (node only, no consensus change) | Start-up snapshots: the state at the tip and the recent block entries every 100 chain blocks and on a clean stop, plus an append-only archive of pruned blocks; a start loads them, checks the state root against the tip block and the files against their SHA-256, and replays only later blocks. Anything that does not match means a full replay, as before. Tested against a full replay of the same data (node/test/snapshot.test.js). |
| F-10 | Accepted testnet risk | One public node (explorer, RPC, seed); more independent operators are needed, not code. |
| F-11 | Mitigated in the explorer | Names cannot be unique (genuine NGOs share names, for example national branches); the explorer lists namesakes with country and registration and warns when two records claim the same country and registration reference, and a false record is removed by a challenge (8.3). |
| F-12 | Accepted testnet risk | A lapsed challenge refunds its bond, so one undecided challenge can delay an attestation by up to 14 days at no cost; changing `Attestation` is a contract update that needs a DAO vote (DAG_SPEC.md 18.3). |
| F-14 | Future work, before deployment | The volunteer fund is not deployed; the node-side committee handover signer is built before it is (section 4.7). |
| I-7 | Owner | psyrob.com still names Testnet v10; the explorer is already correct. |


## 6. Node audit of December 2026 (node 11.3.4): fixes in 11.4.0

Node-only fixes, no consensus change. Each one has a test in node/test/audit-2026-1218.test.js that fails on 11.3.4.

| ID | Finding | Fix in 11.4.0 |
|---|---|---|
| NA-01 | One P2P message of 4 MiB (millions of one-byte RLP items) blocked a node for about 5 s; a HELLO version was not punished | Each message type has a payload size limit, checked from the frame header before anything is buffered or decoded, and an item limit in the RLP decoder (also for blocks and transactions); an oversized or undecodable HELLO is banned; a peer with more than 64 MiB of unhandled messages is disconnected |
| NA-02 | RPC method names from the object prototype (`valueOf`, `toString`) were called, and the answer was never completed, so 256 such requests shut out the RPC and explorer | Methods are looked up as own properties only; the answer is serialised before the status line, a failed answer closes the connection, and idle connections close after 60 s |
| NA-05 | The 32 MiB proof of work was checked before the cheap header checks for peer blocks | Target, time, body hash and miner signature are checked before the proof-of-work worker |
| NA-06 | Node.js releases without the security fixes of 9 December 2026 were accepted silently | `engines` asks for 22.24.0, 24.24.0 or 26.15.0; an older runtime is reported at start and in `/health` (`runtime.outdated`) |
| NA-07 | CF-Connecting-IP was trusted from any local connection, and behind a local proxy every client looked local | The header counts only with `--behind-cloudflare`; a request with a forwarding header is never local |
| NA-08 | Slow readers could hold all download slots | A download that moves less than 8 KiB/s over 30 s is cut off (it can resume with a byte range) |
| NA-09 | The miner wallet file chose its own scrypt cost and GCM tag length | The parameters must be the ones the miner writes, and the tag 16 bytes |
| NA-10 | The stand-in server during replay had no Host check and allowed every origin | Same Host check and cross-origin policy as the real server |
| NA-11 | The end-to-end flow test could exceed its 10-minute limit on slow computers | Limit raised to 20 minutes |
| NA-15 | The home page map tooltip called an undefined function | Fixed |
| NA-17 | The record of signed checkpoints was not flushed to disk, and an unreadable record counted as empty | JSON records are flushed before and after the rename; a signing node whose record cannot be read refuses to sign and says so |
| NA-18 | Committee nodes signed fund approvals read at the tip, before they were final | Only approvals that a final checkpoint covers are signed |
| NA-21 | `eth_getLogs` read every old block of its range from the cold store in one synchronous run (32 s for one batch of 20 queries) | A log index (per address and topic, built with the event index) names the blocks that can match; only those are read, in slices that yield, within a node-wide budget of block reads |
| NA-24 | A certificate was closed at the quorum, so later member signatures were dropped | Signatures are still collected while the certificate waits for a block, and a fuller certificate replaces the pending one (at most 21, one per member) |
| NA-32 | Signing nodes read every fund approval again at each block | Digests are cached; final ones are never read again |
| NA-33 | `eth_feeHistory` read the gas budget outside the chain lock | Read through `readAtTip` |

## 7. Node audit of December 2026: contract fixes in protocol 10.2.0

The contract findings of the same audit were kept out of public texts until the fixes were in force (owner decision,
19 December 2026). Contract updates need a DAO vote, which needs Normal mode (60 elected NGOs), and the network is in
Bootstrap. The fixes were therefore shipped as a node update: release 11.5.0 carries protocol 10.2.0, which puts new
code into seven system contracts at one block (DAG_SPEC.md section 17.3, "Protocol 10.2.0"). The dev council approved
it as node plan 2 on 19 December 2026; it came into force on 26 December 2026 at 13:47 UTC (chain block 389,995), and
the new code runs from chain block 389,996. Address, balance and storage of each contract stayed; the new code only
appends state, and a node checks the hash of every new code before it puts it in place. Tests:
contracts/test/Audit2026.t.sol (each test fails when its fix is removed) and node/test/protocol-10.2.0.test.js.

| ID | Finding | Fix in protocol 10.2.0 |
|---|---|---|
| NA-19 | One holder with 1 % of the locked PSY, split over 100 wallets of 100 PSY, met the 100-voter path of a Treasury proposal and could spend the whole Treasury | The voter-count path (50 or 100 yes voters) is open only to plain Ordinary proposals; every other kind needs the weight floor. One spend takes at most 1 % of the Treasury, and all spends together at most 2 % of the Treasury per 30 days |
| NA-20 | In Bootstrap, whoever held the most locked PSY one block before a proposal decided NGO attestation challenges alone | Token votes that decide a challenge (Ordinary proposals calling `Attestation`) are refused, and not executed, outside Normal mode. Until then an undecided challenge lapses after 14 days, as specified (DAG_SPEC.md 18.3) |
| NA-16 | A passed proposal never expired and could not be cancelled | A passed proposal can be executed for 30 days after its timelock, then it expires. During that time a majority of the elected NGOs can cancel it (`Governor.veto`, state "cancelled") |
| NA-04 | The Treasury could spend PSY that it owed to role holders whose wallets had refused their pay | Refused role pay is kept as owed role pay (`Treasury.rolePayOwed`, taken with `withdrawRolePay()`), and neither a spend nor other role pay can use it |
| NA-03 | NGO reward rounding could promise a few wei more than the contract held | The amount counted as handed out is rounded up |
| NA-13 | Double-signing evidence was not tied to an epoch, so one offence could be reported again under another epoch, or under an older one to keep the current seat | Each piece of evidence (signer and checkpoint number) is used once, and a slashed member also loses its seat in the committee now signing |
| NA-14 | A candidate slashed between the freeze and the seal still got a seat, without a bond | A frozen candidate without a bond at the seal has weight 0 |
| NA-22 | A tied role candidate could withdraw after the seed was known and so change the draw | Withdrawals end when voting closes. The draw runs over the tied list as recorded, and a drawn candidate who is no longer eligible leaves the role vacant for a new round |
| NA-28 | Role pay was recalculated for past months when the rate changed, and a role holder could not be removed | Pay earned so far is settled at the old rate before a new rate applies. An Ordinary proposal can end a holder's term (`RoleElection.removeHolder`) |
| NA-23 | Before the handover two council keys could keep the network paused half of the time, and the README said only the DAO could end a pause early | After a run of council pauses (at most 7 days) the council must wait 23 days, so at most 7 days in every 30 are paused. The texts now say that before Normal mode only the council can end its own pauses |
| NA-31 | A contract update with a new storage layout could stop every node, because the node reads two storage positions of `EmergencyPause` and `UpgradeRegistry` directly | Both contracts report `layoutVersion()` = 1, and a node refuses a contract update of either whose new code reports another number |

Not fixed by protocol 10.2.0:

| ID | Status | Reason |
|---|---|---|
| NA-24 (contract side) | Open | The node side was fixed in 11.4.0 (a fuller certificate replaces the pending one). `FinalityCommittee` still records only the signers of the first certificate recorded for a checkpoint, so a slow member can still miss its reward. No committee exists yet, so nobody is affected today; the fix needs a contract update. |
| NA-30 | Fix released in node 11.6.0 (protocol 10.3.0); in force once the council's node plan has passed its 7-day timelock | A cancelled council key change could be requested again at once. After a cancel the seat now waits 7 days before it can ask again. `DevCouncil` was meant never to change; this is a one-time exception by owner decision of 26 December 2026, with the reason in docs/DECISIONS.md (DAG_SPEC.md 17.2, 17.3). |
| NA-25 | Accepted testnet risk (owner decision) | Same as F-02: the keys stay on one host for the testnet. |
| NA-29 | By design | Operator labels are declared by the miners; the five-operator rule cannot detect one person behind many labels (section 4.3). |
| NA-26, NA-27 | Open | Consensus changes (skipped transactions and block space; rehashing after a new low address); a plan is being written. |
