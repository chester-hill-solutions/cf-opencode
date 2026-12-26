# #455 custody options: independent archive, keys and tenant freshness floor

Date: 2026-12-17 · Base: `ecb8cd5` · Status: investigation and design only.

This brief changes no runtime behavior, adds no production authority and claims no
qualification or gate transition. [#456](https://github.com/chester-hill-solutions/cf-opencode/issues/456)
remains the hard authority-transfer hold, and production restore under
[#455](https://github.com/chester-hill-solutions/cf-opencode/issues/455) is unproven.
The canonical plan remains [PORT-10/PORT-11](../roadmap.md#standalone-host-and-cutover-retained-port-scope);
the [register](../../TODO.md) remains the live task list.

## 1. What is proven, simulated or missing

| Surface | Established locally or in recorded evidence | Simulated or missing |
| --- | --- | --- |
| Store durability (#456) | Current negative result: PGlite 0.6.3 NodeFS and plain SQLite DELETE/FULL lost acknowledged pairs on reset. | No authoritative store has met the #456 commit/restart/machine-loss bar. No custody design can make acknowledgement durable by itself. |
| Named workspace backup and checkpoint binding (#476, #758) | [backup.test.mjs](../../bench/hybrid/storage/backup.test.mjs) 7/7 locally. Export of one named immutable revision and its ancestry does not write to the source, excludes live writer authority and uncommitted candidates, and round-trips exactly. [backup.mjs](../../bench/hybrid/storage/backup.mjs) pins workspace ID, revision ID and canonical object bytes/metadata SHA-256 before destination `create`; stale, wrong-scope, changed-byte, corrupt and missing-parent snapshots make zero writes; interruption leaves no published head; head is published last. | In-memory Stow fixture only. Stow v1 has no tenant namespace. The caller supplies workspace ID, checkpoint, fencing and freshness; a trusted older checkpoint can still authorize historical data ([#455 comment](https://github.com/chester-hill-solutions/cf-opencode/issues/455#issuecomment-7824043325)). Wrong-tenant rejection, deletion resurrection and stale activation refusal are not properties of this primitive. |
| Synthetic second operator (#478, #765) | [cold-restore.mjs](../../bench/hybrid/storage/cold-restore.mjs) and its tests reject stale A+A against separately supplied B before create or writes, authenticate/decrypt the archive, refuse tamper before the adapter, preserve no head on interruption and restore B exactly. Joint rollback to A+A after B remains accepted (one create, three PUTs) as the declared negative boundary ([#455 comment](https://github.com/chester-hill-solutions/cf-opencode/issues/455#issuecomment-7825663202)). | `held`, `current`, `writerStoppedGeneration`, `deletionBound`, `receiptBound` and `authenticated: true` are a caller-created mock record. No durable independent floor, signature, tenant map, freeze generation, real writer stop or deletion/receipt enforcement exists behind them. |
| Sealed journal envelope and offline restore | [restore/README.md](../../bench/hybrid/standalone/pglite/restore/README.md) records eight Linux x64 container outcomes: complete 2/2, stale 2/3 (op-1 unresolved held, op-2 externally resolved pending verification, op-3 acknowledged/missing) and refusals for missing/wrong key, altered/truncated/header-damaged archive and swapped receipts. Dispatch stays disabled. In-memory `compare`/`seal` negative checks were replayed 8/8 on 4d7a55d. | The local trusted runner is the single source, observer, reference holder, receipt holder and key holder; all four parts are staged and delivered by that runner on one physical host. Stale is a comparison result, not an activation interlock. On this worktree the fixture test suites fail because `bench/hybrid/standalone/pglite/node_modules/@electric-sql/pglite` is not installed (see §6); no Linux controller or independent key delivery was run here. |
| Writer fencing and identity | [workspace-writers.mjs](../../runtime/stow/workspace-writers.mjs) has per-workspace conditional head/ETag CAS writer queue, monotonic fences, durable cancel intents/decisions, native stop-evidence checks and failure tombstones. [managed-stow-authority.ts](../../scripts/managed-stow-authority.ts) binds one managed scope to a private local marker and HMAC identity before serving. | Fencing stops at one workspace object store. There is no durable cross-process or tenant freeze generation, no freeze receipt covering in-flight leases/jobs, and no deletion/receipt high-water floor. The managed-Stow marker is a scope confirmation, not a tenant map or freshness anchor. |
| Paired hosts and real second operator | Recorded merge CI covered one scoped Worker/Bun edit-recovery comparison; local paired smoke on 4d7a55d failed with the Worker timing out at 90 s ([#455 qualification](https://github.com/chester-hill-solutions/cf-opencode/issues/455#issuecomment-7822322422)). | No second host/operator rehearsal, no denied-Cloudflare network proof, no real backout, no measured RPO/RTO, operator time or loss, and no physical host-loss test. #478 remains blocked on #476/#477 and the gates above. |

## 2. What must be independently held

Independence means held outside the runtime host, the agent-writable workspace and
Cloudflare, and by a trust domain that can refuse the runtime and the archive path
it protects. Custody of only an encrypted blob is not enough.

| Item | Contents and reason |
| --- | --- |
| Encrypted archive and export manifest | Versioned typed export parts (conversation state, ledger/holds/receipts/unknowns, settings, identity mapping, checkpoints, key references), ciphertext, schema/format/version, expiry/retention terms, counts/digests, checkpoint and cut references. The manifest contains no raw keys or reusable credentials. |
| Recovery keys and key lineage | Random per-archive data key wrapped by a customer or independent recovery key; key ID, scope/purpose and rotation/revocation lineage in the manifest. Key material travels by a channel separate from the archive and is never in the archive, floor, receipts, logs, argv or environment. Existing [archive-crypto.ts](../../src/archive-crypto.ts) ABO1 AES-256-GCM framing is the payload primitive; key envelope/lineage remains #461. |
| Tenant freshness floor | Authenticated monotonic high-water record per tenant/workspace/ledger scope. It states the accepted cut, archive manifest digest, checkpoint digest, authoritative store generation, writer-stopped/freeze generation and stop-evidence digest, latest acknowledged ledger/receipt/wake high-water, deletion/retention bound and expiry. The verifier also retains its own append-only head (sequence plus record digest) outside the target and archive paths, so an old signed floor cannot be replayed against a newer head. |
| Frozen cut and stop evidence | Durable freeze receipt issued by the authoritative store after ingress/admission and new writes are frozen, in-flight owners are stopped or recorded as unresolved/unknown, and the writer generation is durably fenced. The floor binds the freeze receipt digest; export uses that exact cut. |
| Deletion, expiry and receipt bounds | Actual retained deletion/tombstone inventory, expiry/retention rules and high-water bounds for receipts and acknowledgements, not placeholder integers. Restore must refuse an archive that lacks deletions/expiry already covered by the floor while preserving unknown holds as unknown. |
| Tenant mapping and restore authorization | Authenticated mapping of principal/account/tenant/agent/conversation/workspace/ledger scopes to archive namespace and key IDs (#459/#460). Restore requires explicit authorization by the owning customer/operator, preferably two-person for customer data, with forced reauthentication after cross-host migration. Historical grants or credentials must never regain live authority. |
| Operator verifier trust anchor | The verifier checks a pinned signing public key (reuse the reviewed ES256/JWS pattern in [trace-bundle.ts](../../src/trace-bundle.ts) rather than inventing crypto) and its own floor head. The runtime and archive store receive only the public verification key or contract; they never hold the floor signing key. |

### Threat and rollback model

Defends against: loss/corruption of the primary host or archive copy; a compromised
agent/workspace deleting or rewriting backups; a compromised or mistaken single
operator restoring a stale/foreign archive; tampered/truncated/missing parts; wrong
key or tenant; replay of an older archive with its own matching old checkpoint/floor;
deletion resurrection from an older export; a stale or network-partitioned old writer
continuing after cutover; and relying on Cloudflare to tell the operator which copy is
current.

Cannot defend against: simultaneous compromise of the runtime, all archive copies, the
recovery key and the independent floor verifier/key; loss of the only key and all key
shares; a verifier losing its own floor head on first use without an out-of-band pin
(trust-on-first-use cannot distinguish a legitimate first restore from joint rollback);
or a malicious authoritative store that never durably committed the frozen cut. A
synthetic operator or a second directory owned by the same compromised administrator is
not an independent trust domain.

### Freeze, fencing and freshness without Cloudflare

1. Freeze ingress/admission and new writes at the authoritative store, stop the active
   owner/executors or mark unresolved work unknown under its original operation ID, and
   durably advance the writer generation so late writes from the old generation are
   refused. Issue a freeze receipt with the cut tuple and stop evidence digest.
2. Export the named committed revision/state under that cut, with writer authority and
   queue intent excluded. Encrypt with a fresh data key; deliver ciphertext, recovery key,
   floor record and authorization through separate channels. Update the verifier's
   monotonic floor head and sign the new record.
3. Offline verifier (independent host or offline operator device, Cloudflare credentials
   and network denied): authenticate the floor record and its chain to the verifier's
   local head; authorize the tenant mapping; decrypt with the separately delivered key;
   verify manifest/version/scope/key IDs, exact object/checkpoint digests, cut and
   freeze/stop match, deletion/receipt bounds and expiry; compare holds/receipts. Any
   wrong tenant/key/version, missing/altered part, older floor or bound regression stops
   before destination creation with zero writes.
4. Stage into a fresh empty destination: write content, verify every key/byte/digest and
   ancestry, publish head last, and never restore live writer state or grants. Interrupted
   staging leaves no head; retry resumes once without duplicate keys. Activation, if any,
   occurs only under a fresh generation and a separate authorization/receipt; dispatch
   stays disabled for unresolved/unqualified paths.
5. Backout reverses the gate: fence the target first, reconcile externally retained
   receipts/holds and changes, and only then restore updated state to source. Never reopen
   a stale source as a second writer.

## 3. Synthetic rehearsal versus real independent custody

Synthetic/local rehearsals can prove: parser/schema bounds, signature/chain/floor
refusal, stale/wrong-scope/wrong-key/tamper/truncation zero-write refusal, exact
round-trip digests, interrupted-staging behavior, hold/unknown presentation, simulated
freeze generation refusal, and isolation of test directories/processes.

They cannot prove: that the custodian, operator, verifier and key holder are actually
separate people/devices/administrators; that the floor signing key or recovery key is
unavailable to the runtime/agent; that offline media/WORM storage survives machine,
disk or site loss; two-person authorization; real deletion across every index/export;
real host-loss RPO/RTO; absence of Cloudflare network/credentials on a fresh host; or
#456 durability of the authoritative store. Those require real independent holders and
a real paired-host/offline-operator run under #478 (after #476/#477 and the authority
gates), with denied-network and receipt evidence.

## 4. Options and recommendation

| Option | Independence and mechanism | Effort / risk | Assessment |
| --- | --- | --- | --- |
| **A. Offline two-channel package + detached signed floor** | Customer/independent custodian holds encrypted archive; recovery key and signed floor head sit on a separate operator-controlled device/host/offline media (optionally hardware token for signing/approval). Verifier checks local monotonic head, signature chain and exact cut. No new service or Cloudflare dependency. | Medium / medium: manual operations, floor-head loss/reset needs a defined recovery path, relies on real separation of people and media. | Best first contract: portable, matches sovereignty, reuses existing envelope/checkpoint/restore primitives. Does not by itself prove two-person or host-loss custody. |
| **B. Paired independent verifier host** | A second standalone host in a different administrative/network domain stores the signed floor log, recovery key (or key share) and/or encrypted archive, and runs the read-only verifier. Target host receives only a verified cut. | Medium–large / medium: second host cost and operations, correlated admin/SSO/backup paths can still compromise both hosts. | Best qualification vehicle and #478 rehearsal target; combine with A so an offline copy/head still exists. Real independence requires distinct credentials/humans, not just two containers. |
| **C. Split-key/threshold custodian** | Per-archive data key wrapped to multiple independent recipients or split 2-of-3 (customer, operator, offline recovery); restore requires quorum. | High / high: key ceremony, share custody, lockout/key-loss recovery, rotation and audit complexity. | Strongest single-device/operator compromise tolerance, but premature before #461 key lineage and a real tenant/custodian requirement. Do not invent threshold crypto in the first slice. |
| **D. Dedicated append-only archive/floor service or external anchor** | Independent WORM/append-only Stow namespace or transparency/WORM anchor for floor and encrypted archives, automated retention. | Large / large: new service to operate, availability/retention/quotas and dependency risk; an external SaaS anchor conflicts with the Cloudflare-free portability objective unless truly optional. | Defer. Offline/paired-host media and local signed chain cover the bounded need; revisit only with measured scale/retention demand. |

**Recommendation:** specify and qualify Option A's portable contract first, using
Option B as the independent verifier/host for the real #478 rehearsal. Keep C and D
behind explicit demand and #461. Do not wire custody authority into production runtime
before #456 provides a durable authoritative store and #459/#460/#461/#465 supply the
ledger, identity, key and archive contracts.

## 5. Next implementable slice

**Proposed ID: `PORT-10-CUSTODY-FLOOR`** (fixture/reference slice only; no production
behavior change, no qualification claim).

Deliver a bounded reference verifier and contract under `bench/hybrid/storage/`,
reusing `exportWorkspaceObjects`/`restoreWorkspaceObjects`, `archive-crypto.ts` and the
existing ES256 verification pattern:

- Versioned `CustodyCutV1`, `CustodyFloorRecordV1` (sequence, previous digest, tenant/
  workspace mapping reference, cut, checkpoint/archive digest, freeze generation/stop
  evidence digest, ledger/receipt/deletion bounds, expiry, key ID, signature) and
  `CustodyEnvelopeV1` parts (archive, references, key delivered separately). No raw key
  in archive/manifest/receipt/log.
- Verifier-owned append-only floor head outside target/archive; read-only offline CLI
  with explicit operator authorization input; no Cloudflare imports, config or network.
- Fixture freeze/fence record supplied by the authoritative-store seam (contract first;
  real store integration waits on #456/#459/#460/#461/#465).
- Acceptance tests: (1) latest floor B rejects replay of A archive + A held record + A
  signed floor before any create/write, including chain/signature/expiry/TOFU-root
  failures; (2) wrong tenant/workspace/key ID/key/version/schema, missing or altered
  part, checkpoint mismatch and digest mismatch make zero creates/puts/head; (3) missing/
  mismatched freeze receipt, stale writer generation, missing stop evidence or bound
  regression refuses; old-generation writes/receipts refused; unresolved holds remain
  held; restored writer/grants are absent; (4) expiry/deletion omissions require
  authorized evidence and missing acknowledged receipts/unknowns stay visible without
  resend/release; (5) key material is absent from archive/receipts/logs/argv/env and
  delivered separately; verifier works with network disabled and no Cloudflare
  symbol/env; (6) interrupted staging leaves no head, retry resumes once, exact round-trip
  and prompt return; (7) two isolated local roots/processes show the refusal matrix,
  explicitly labelled synthetic.

Effort: one focused fixture slice; low runtime risk because nothing production is wired.
A real second host/operator, real key/floor custody, physical loss and backout remain
#478 acceptance and cannot be closed by these tests.

## 6. Local checks and limits in this design slice

- `node --test bench/hybrid/storage/backup.test.mjs`: 7/7 pass on `ecb8cd5`.
- `bun test --no-env-file --no-install bench/hybrid/standalone/pglite/restore/restore.test.ts`:
  0/5 fail, and `sealed.test.ts`: 2/13 pass (11 fail). Cause: the fixture
  `bench/hybrid/standalone/pglite/node_modules/@electric-sql/pglite` is absent in this
  worktree (the harness pins Linux x64/Bun 1.4.5 and installs that frozen fixture
  separately); this is not a product regression or new evidence about restore.
- `bun test tests/work-register.test.ts`: 5/5 pass (1735 expect() calls) after adding the register row. `bun run check:dry` passed (`40/clones 51`, `50/clones 30`) and `bun run check:config` passed (`wrangler.jsonc ↔ wrangler.test.jsonc`).
- No runtime code, tests or roadmap gates changed. No independent custodian, second
  host/operator, hardware key, Cloudflare-denied host, production restore or #456
  authority proof was executed. A green fixture test would prove software behavior
  only, not custody.
