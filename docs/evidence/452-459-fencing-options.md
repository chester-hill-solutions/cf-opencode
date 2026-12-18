# #452 / #459 · Durable owner fencing and effect reconciliation — options brief

**Investigation and design only · 2026-12-18 · base `origin/main` `6b50172` · branch `investigation/452-fencing`**

This brief changes no runtime behavior, schema, test, default, roadmap gate or
qualification claim. The canonical plan remains [the roadmap](../roadmap.md#hybrid-execution),
the live task list remains [the register](../../TODO.md), and the capability
inventory remains [the sovereignty exit map](../sovereignty-exit-map.md).
[#456](https://github.com/chester-hill-solutions/cf-opencode/issues/456) is still
the hard authority-transfer gate. The checked directory-fsync ledger barrier
from [PR #783](https://github.com/chester-hill-solutions/cf-opencode/pull/783)
reports its `guest-reset` job succeeded in
[CI run 50225820384](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/50225820384)
for the `ledger-barrier` profile (three fresh-ext4 resets with the `sqlite-full`
negative control). The existing `PORT-0-RESET-CI` register row still records
hosted CI pending for its earlier base; this docs/TODO-only brief neither edits
that row nor changes the gate. That run is evidence for one Ubuntu/fresh-ext4/
QEMU profile and does not establish ENOSPC/EIO, kill between SQLite `COMMIT`
and the production directory fsync, host crash, physical/power loss, backup
freshness or arm64 semantics. The current store
stays authoritative, dispatch stays disabled, and [#457](https://github.com/chester-hill-solutions/cf-opencode/issues/457)
stays gated.

## 1. Governing constraints

- **Sovereignty and portability first.** New fencing logic belongs in the
  transport-neutral core and standalone/Linux path. No new Cloudflare binding,
  Durable Object, D1/R2/KV/Queue/Workflow, cron, Worker entrypoint or deploy
  surface is proposed. Reuse existing checked ledger, scoped storage, Stow
  writer and Settings accounting primitives rather than forking them.
- **No authority from a fixture.** Local process recovery, injected SQLite
  transactions and synthetic two-process fixtures prove protocol properties at
  most; they are not a deployed authority, not cross-host parity and not a gate
  transition.
- **Honest limit.** A local fence can refuse stale commits and prevent blind
  resend, but it cannot prove physical durability, rollback freshness, host-loss
  recovery or exactly-once delivery to an upstream that offers no idempotency or
  readback. Those require [#456](https://github.com/chester-hill-solutions/cf-opencode/issues/456)
  storage qualification and [#455](https://github.com/chester-hill-solutions/cf-opencode/issues/455)
  independent custody/freshness.

## 2. What is proven, and what is missing

### Proven or recorded locally

| Surface | Established now | Scope and limit |
| --- | --- | --- |
| Checked directory-fsync ledger | [`scripts/standalone-workspace-ledger.ts`](../../scripts/standalone-workspace-ledger.ts) opens an owned private state directory with `O_RDONLY|O_DIRECTORY|O_NOFOLLOW`, verifies original dev/ino/uid/mode, fsyncs the directory after provisioning and after every serialized `COMMIT`, before ACK. A barrier failure throws typed `StandaloneLedgerCommitUncertainError`, closes and poisons the handle (including queued work) and refuses retry until reopen/inspection. Test hooks inject open/sync/close/identity faults; [`tests/standalone-workspace-ledger-barrier.test.ts`](../../tests/standalone-workspace-ledger-barrier.test.ts) covers ordering, rollback, poisoning, reopen and directory replacement. | SQLite DELETE/FULL with explicit directory barrier. Local tests are Darwin; [PR #783](https://github.com/chester-hill-solutions/cf-opencode/pull/783) [CI run 50225820384](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/50225820384) reports the `guest-reset` job succeeded for three fresh-ext4 resets of `ledger-barrier` and rejection of the `sqlite-full` control; the existing `PORT-0-RESET-CI` row still says hosted CI pending on its earlier base. ENOSPC/EIO, kill between commit and sync, host crash, physical loss, backup freshness and arm64 remain unproven. |
| Single-owner PGlite journal fixture | [`bench/hybrid/standalone/pglite/journal/authority.ts`](../../bench/hybrid/standalone/pglite/journal/authority.ts) stores bounded operations, receipts and wakes in one checked-ledger transaction; [`controller.ts`](../../bench/hybrid/standalone/pglite/journal/controller.ts) fences one controller with a Linux `flock` on an inherited directory descriptor plus an in-process UUID generation token; [`contender.ts`](../../bench/hybrid/standalone/pglite/journal/contender.ts) and [`projection.ts`](../../bench/hybrid/standalone/pglite/journal/projection.ts) run kill/rebuild fixtures. Repeated ext4 reset/controller trials recorded for `journal-owner` and `journal-dir` passed. | The generation is a per-open in-memory `randomUUID` token, not a persisted monotonic generation. `flock` is a same-host advisory liveness lock that ends on close/death and can be bypassed by a process that never takes it. The journal has ten synthetic ops only; no Settings, workspace, identity, host-loss or rollback proof. |
| Fixture owner generation and drain | [`bench/hybrid/storage/workspace-lifetime.ts`](../../bench/hybrid/storage/workspace-lifetime.ts) acquires a generation by compare-and-swap in a transaction, binds guarded transactions with a stale-generation check, drains pending edits to `released`, and serializes handoff with dispatch through `effect()`. [`portable-turn-controller.mjs`](../../bench/hybrid/standalone/portable-turn-controller.mjs) and [`portable-locked-turn.mjs`](../../bench/hybrid/standalone/portable-locked-turn.mjs) show stale generation `409`, stale current-ETag PUT refused, two SIGKILLs, retained conflict, zero recovery PUTs. | Fixture-only SQLite/PGlite KV and synthetic admission. Generation is not persisted by production admission or Settings, is not tied to a tenant/ledger scope, and does not cover already-dispatched external effects. Linux `flock` path is required; Darwin rejects it by design. |
| Managed Stow editing and conflict recovery | [`runtime/stow/workspace-writers.mjs`](../../runtime/stow/workspace-writers.mjs) uses HEAD conditional ETag CAS, a monotonic workspace `nextFence`, FIFO writer owner/queue/completed receipts, durable native cancel intents/decisions and stop-evidence checks. [`reconcileWorkspaceEdit`](../../runtime/stow/workspace-writers.mjs) classifies `committed`, `conflict`, `queued` or `unknown` by head/revision ancestry and blob lengths, without reissuing writes. #464 evidence records stale-ETag refusal, conflict retention and zero recovery PUTs. | Fencing stops at one mutable workspace object store/HEAD. It does not fence conversation state, Settings holds, usage or wakes, and it is not atomic with them. Reconciliation exists for workspace candidates, not for prompts, provider charges or arbitrary effects. Stow v1 has no tenant namespace or trusted latest floor. |
| Settings holds, usage and retirement | [`src/settings-reservations.ts`](../../src/settings-reservations.ts) and [`src/settings-usage-ledger.ts`](../../src/settings-usage-ledger.ts) write reservation holds, retirement records, usage sources and dated aggregates in injected transactions. Wrong-date release returns `409`; unknown cost remains held; duplicate sourced usage counts once on the original UTC date; wrong-attempt release is refused. [`src/conversation/budget-reservations.ts`](../../src/conversation/budget-reservations.ts) persists a proposed reservation and dispatch/observation state before prompt; release requires a matching acknowledged owner. [`tests/qualification-ledger.test.ts`](../../tests/qualification-ledger.test.ts) and shared oracle [`test/helpers/qualification-ledger.ts`](../../test/helpers/qualification-ledger.ts) cover race, UTC rollover, workspace-directory replacement, restart, lost acknowledgement and late source replay. | These are real handlers over injected SQLite/fixture storage, not a provisioned standalone Settings authority. Reservation/usage/release requests carry no owner generation, so a stale process holding the original operation ID/date can still call Settings directly. The shared oracle explicitly notes generation fencing belongs before `/usage`; Settings has no generation. |
| Activation retirement and late-reply refusal | [`scripts/standalone-session-admission.ts`](../../scripts/standalone-session-admission.ts) keeps one process-local activation per private directory inode/conversation, sets a local `closed` flag, checks it synchronously before each Settings call and prompt, and throws on a reply observed after close. Startup can retire both ready/pending actors and reopen; replacements survive a stalled sibling's late reply. [#452 qualification](../evidence/port-452-qualification.md) records zero retired `POST /usage` requests after the dispatch fence, one live report, unchanged replacement inventory and wake. | Retirement is activation-local. A request already sent before retirement may still commit inside Settings; the fence cannot retract it. The qualification records explicitly that already-sent requests still need reconciliation. No durable cross-process owner generation exists in the admission path, and two startup slots can still stall. |
| Joined #464/#459 fixture | [`portable-locked-turn.mjs`](../../bench/hybrid/standalone/portable-locked-turn.mjs) and the joined fixture bind the locked controller admission to a live dated SQLite Settings hold (reservation-derived `operationID`, `msg_<reservationID>` prompt), isolate Settings from the PGlite directory, keep the hold identical across two SIGKILLs, refuse a stale-generation HEAD write, and preserve unresolved missing terminal usage. | Synthetic only; explicit recovery prompt is #464 evidence and does not satisfy [#695](https://github.com/chester-hill-solutions/cf-opencode/issues/695) no-new-prompt recovery. Settings has no generation fence; Linux owned mode is unrun locally on Darwin. |

### Missing capabilities

1. **Durable cross-process generation/owner fence.** No production standalone
   authority persists a monotonic owner generation for a conversation/ledger/
   Settings scope and checks it at every commit. Existing mechanisms are:
   process-local activation `closed` flag, Linux advisory `flock`, fixture KV
   generation in `workspace-lifetime.ts`, in-memory UUID token in the journal
   controller, and Stow's workspace HEAD fence count.
2. **Stale process/writer refusal across generations.** Settings
   reserve/usage/release and workspace HEAD writes do not validate an owner
   generation. A paused old process that resumes after a successor takes over
   can issue a new request with the original operation ID/date (or a valid old
   ETag) unless a local activation guard or ETag precondition happens to catch
   it. There is no durable rule that generation *G* can never mutate after
   *G+1* is allocated.
3. **Retired accounting and late acknowledgements.** Local retirement stops
   new calls and stops a late reply from advancing the retired reader, but an
   already-dispatched request can commit later. The system lacks a single
   authoritative commit/reconcile record that distinguishes "sent before
   fence, outcome unknown" from "refused before commit", and no stale owner can
   be refused at the authority commit point.
4. **Reconciliation of already-dispatched effects after owner loss.** Existing
   recovery handles a queued hold, observation renewal, explicit same-session
   workspace lookup and Stow candidate ancestry. It does not provide a general
   operation/effect ledger for prompt sends, provider charges, Settings
   mutations and wakes, nor a startup sweep that classifies each dispatched
   effect as committed, not started, failed or unknown without blind resend.
   An interrupted immediate reservation without durable input remains
   unresolved.
5. **Atomicity across stores.** Conversation state, Settings accounting and
   Stow workspace HEAD live in separate stores with separate commit points.
   There is no single transaction spanning them. Any design must state either
   one unified authority (all fenced effects in one ledger) or per-adapter
   preconditions plus reconciliation; claiming cross-store atomicity without
   that is false.
6. **Independent custody and rollback resistance.** No durable external floor
   binds a freeze generation, stopped-writer evidence, deletion/receipt bounds
   and freshness. Copying an older ledger snapshot with a valid older generation
   is not distinguishable locally from a legitimate first start.

## 3. Threat model and failure windows

**Assumed environment for a local fence:** one trusted host, one owning Unix
UID, private state directory verified by identity, cooperating OS processes and
a bounded set of independent adapters (OpenCode, Stow, Settings ledger,
synthetic provider). A local fence does not defend against a compromised root
or administrator, malicious code that can rewrite both primary and backup
state, disk hardware lying about flush, or host/site loss without external
custody.

**Threats:**

- **Split brain / double owner:** two processes believe they own the same
  conversation, ledger scope or workspace; both dispatch prompts, usage reports,
  releases or workspace writes.
- **Stale writer after takeover:** old owner is paused (scheduler, GC, page
  fault, network wait, SIGSTOP), successor advances generation, old owner
  resumes and commits against stale assumptions.
- **Lost reply or crash at any boundary:** effect accepted externally but local
  commit/ACK missing; retry duplicates a prompt, charge, write or wake.
- **Late acknowledgement:** an old request or session-log reader replies after
  retirement and mutates replacement state or adds duplicate usage.
- **Stale HEAD/ETag or queued candidate:** competitor publishes a later
  workspace revision; old writer PUTs against stale parent or drains a pending
  candidate after ownership changed.
- **Clock/lease failure:** wall clock jumps backward/forward, host sleeps,
  lease expires while old owner is still alive, or PID is reused; a lease-only
  design grants a second owner.
- **Rollback/restore:** an old valid snapshot or backup with an older generation
  is restored as live state; local monotonic counters reset and accept stale
  writers/charges as current.
- **External effect with no idempotency:** upstream charges or accepts an
  effect, provides no receipt/query/idempotency key; local fence can preserve
  unknown but cannot prove accepted vs not started.

### Failure windows

| Window | What may happen | Required durable state / response |
| --- | --- | --- |
| **W0 · before intent/reserve commit** | Crash or stale owner before any durable record. | No effect sent, no hold to preserve. Retry under a fresh generation is safe only after normal admission; do not reuse an uncommitted identity as if it existed. |
| **W1 · after reserve/fence commit, before dispatch intent** | Hold/intent exists, no external call sent. | Successor sweeps record, proves "not dispatched" from durable state, may release the hold or dispatch under the original/fenced protocol. Never create a second owner generation for the scope; the effect keeps its original operation/effect identity. |
| **W2 · after dispatch marker, during/after send, before external acceptance is known** | Marker says dispatcher may have sent; outcome unknown to authority. | The marker must be durably committed and directory-fsynced *before* the external call. On owner loss the only safe state is `dispatched/unknown`; successor reconciles, does not resend. |
| **W3 · external adapter accepted, before local completion/usage commit** | Upstream prompt/charge/write exists; authority has no receipt. | Hold stays visible. Reconcile by stable operation/effect ID and adapter idempotency/readback (Settings row, Stow ancestry, OpenCode `msg_<reservationID>`, provider receipt if available). Commit original result once; unknown stays held if proof is absent. |
| **W4 · local completion commit, before client ACK** | Authoritative receipt/settlement/wake committed; caller did not receive reply. | Successor reads committed record and replays the exact receipt/result; no second effect, usage or wake. Poisoned handle after uncertain barrier forces reopen/inspect original key first. |
| **W5 · competing successor / clock pause** | Two contend to take over; old owner still executes or resumes. | Only one durable generation increment commits; every later write checks the new generation at its linearization point. Wall clock, TTL, PID and `flock` are liveness hints only, never authority. |
| **W6 · late ack from retired generation** | Old process posts usage/release/workspace PUT/session completion after successor owns scope. | Typed stale refusal at authority/adaptor commit, zero state/inventory change. If the old request already committed inside the old generation's authority window, it is original evidence reconciled once, not retracted or replayed as a new charge. |
| **W7 · stale HEAD/ETag or workspace candidate** | Old writer publishes against old parent or drains queued edit after takeover. | Conditional HEAD CAS refuses stale PUT; candidate stays readable as conflict; writer fence/generation binds to current owner. No recovery PUTs; parent/conflict retained. |
| **W8 · late Settings usage/release or UTC rollover** | Old report arrives on next day or after retirement; wrong-date release; duplicate source. | Date is bound to original grant; wrong-date/wrong-attempt release `409`; retired key immutable; identical source/amount updates once; unknown holds not released. Add fence generation check at commit to stop stale generation mutations. |
| **W9 · rollback/restore, host crash or physical loss** | Older disk image or backup with older valid generation is activated; or disk loses acknowledged writes. | Local fence cannot detect both. Requires #456 target-storage proof and #455 independent monotonic floor/freeze/keys/verifier outside the runtime host. |
| **W10 · cross-store takeover/fence application ordering** | Successor advances generation in a control ledger while a separate Settings or Stow store still accepts the old generation; or successor crashes after control takeover and before advancing the separate store's fence. A paused old owner can then mutate the separate store even though the ledger says it is retired. | The selected design puts all fenced state, including Settings accounting, in one checked-ledger transaction. For an unmigrated separate store, a token passed from the control ledger is not authority: either that store persists/owns the current generation and participates in an explicit freeze/generation-advance ordering with documented takeover crash recovery, or it remains only precondition+reconciliation fenced and cannot refuse stale generations at commit. |

## 4. Invariant definition for durable generation/owner fencing

**Definitions**

- **Scope:** stable authority partition identity, e.g. tenant + agent +
  Settings ledger scope, or tenant/workspace/conversation scope for admission.
  Scope and key encoding must be unambiguous and never derived from mutable
  local paths alone.
- **Owner record:** durable row per scope containing at least
  `schemaVersion`, `scope`, `generation` (strictly increasing safe integer or
  equivalent ordered token), `ownerNonce`, `state: active | retired` and
  optionally the digest of the predecessor record. Timestamps are diagnostic,
  not fencing authority.
- **Fence token:** `(scope, generation, ownerNonce)` carried on every mutation,
  effect intent, dispatch marker, receipt, settlement, release and workspace
  publication.
- **Effect record:** durable row keyed by `(scope, kind, operationID)` (with
  optional attempt sub-key) holding request digest, owning generation,
  lifecycle state, adapter target/idempotency key, result digest/receipt and
  evidence references.
- **Linearization point:** the single durable commit (with checked directory
  fsync before ACK) that accepts or rejects a mutation/effect transition.

**Fencing invariants**

- **F1 — Single active owner.** For each scope at most one generation is
  `active`; a new owner cannot act until its generation record is durably
  committed and predecessor fenced.
- **F2 — Monotonic, durable allocation.** Generation is allocated only by an
  atomic CAS/transaction on the durable owner record (expected predecessor
  generation or serialized transaction), persisted and directory-fsynced before
  use or ACK. Reuse, lower generation, foreign scope and duplicate concurrent
  allocation are refused. Reopen never resets the counter.
- **F3 — Commit-time generation check.** Every authoritative mutation,
  dispatch marker, receipt, usage source/aggregate write, release/retire, wake
  claim and workspace head publication verifies
  `request.fence === current active owner` **and** its application precondition
  (revision/parent/ETag, reservation ID/date/amount, expected state) inside the
  same transaction at the linearization point. A check performed only before
  an await/dispatch is not a fence. This is a requirement on a fenced
  authority/store; a separate store that neither owns the current generation
  nor shares the transaction is covered only by F9 precondition+reconciliation
  until migrated (W10).
- **F4 — Durable intent before effect.** For every non-transactional external
  effect, the intent and `dispatched` marker are committed before the adapter
  call. State + wake + reservation/fence that must survive together commit in
  one authority transaction. Completion/idempotent receipt commits separately
  after the adapter result.
- **F5 — Stale refusal, read-only evidence.** A request from a retired
  generation or wrong scope can never create or modify authoritative state,
  wakes, holds, usage, workspace head or queued candidates. Read-only lookup of
  original operations/receipts remains allowed to identify unknown work.
- **F6 — Idempotent completion.** At most one committed result exists per
  effect identity. Retrying with identical identity/request returns the original
  result; conflicting identity or amount fails. Duplicate/late usage evidence
  counts once on the original date/scope. Retired holds and releases are
  immutable; late evidence can only reconcile the original effect.
- **F7 — Takeover preserves uncertainty.** Successor takeover fences the old
  generation before any successor dispatch. Prior-generation unresolved
  dispatched effects remain `unknown` and visible with original operation ID;
  successor may reconcile but never releases an unknown hold as if proved, and
  never resends without proof the effect was not started (prefer no auto-resend
  at all).
- **F8 — No clock or lease authority.** Wall-clock time, TTL leases, PID locks
  and advisory `flock` may optimize exclusion/liveness but never authorize a
  commit. Pauses, clock skew and lease expiry cannot make an old generation
  valid or create a second active owner.
- **F9 — Adapter obligation.** External adapters must either reject stale
  fence/precondition (e.g. Stow conditional ETag, Settings transaction
  generation check) or accept an idempotency key and support readback (OpenCode
  message ID/session log). If an adapter has neither, its effect remains
  unknown until operator/external evidence resolves it.
- **F10 — Uncertainty is sticky.** If a barrier/fsync failure makes a commit
  uncertain, the handle is poisoned, queued work is refused and retry stops.
  Reopen and inspect the original operation key/effect record before any next
  attempt; no blind retry and no automatic rollback of an unknown external
  effect.

### Atomic commit boundaries

1. **Selected design — one checked-ledger authority transaction.** All fenced
   state for a scope lives in one checked-ledger transaction: owner generation/
   fence, effect intent/dispatch marker/receipt, conversation state and wakes,
   and the scoped Settings accounting rows (reservation holds, usage sources/
   aggregates, retirements, leases). There is one reservation/hold owner; the
   existing Settings accounting handler logic is reused against this authority
   rather than kept as a second hold authority. The checked directory fsync is
   part of ACK, not an afterthought.
2. **External effect boundary (Stow, OpenCode, provider).** These cannot join
   the SQLite transaction. They are governed by (a) a durable pre-dispatch
   marker in the authority, (b) an adapter precondition or idempotency key, and
   (c) reconciliation after owner loss. Stow's HEAD ETag CAS is a conditional
   commit precondition; to refuse stale generations it must also carry and
   check the owner generation (option 2), otherwise it is only precondition+
   reconciliation fenced. **A fence token passed to a separate Settings handler
   is not authority unless Settings persists/owns the current generation or
   shares the authority transaction.** A separate store that merely receives a
   token can still accept an old generation; that is W10.
3. **Unmigrated separate stores are not generation-fenced.** If conversation/
   Settings/workspace stay in separate stores and neither owns the current
   generation nor shares a transaction, report them only as precondition +
   reconciliation fenced; they cannot refuse stale generations at commit until
   migrated into the selected authority or given their own persisted generation
   freeze/advance protocol with defined takeover ordering and crash recovery.
   The selected portable design is the single checked ledger; adapters then
   reference its effect IDs.

## 5. Candidate designs, ranked by effort and risk

| Rank | Option | Mechanism and fit | Effort / risk | Hard limits |
| --- | --- | --- | --- | --- |
| **1 (recommended reference first)** | **Fenced authority ledger on the checked SQLite ledger (selected: all fenced state in one transaction)** | Extend/reuse [`scripts/standalone-workspace-ledger.ts`](../../scripts/standalone-workspace-ledger.ts) (DELETE/FULL, checked directory fsync, poisoning) and scoped storage [`scripts/standalone-conversation-storage.ts`](../../scripts/standalone-conversation-storage.ts) with versioned owner/fence, effect intent/dispatch/receipt, conversation state/wakes and scoped Settings accounting rows (reservation holds, usage sources/aggregates, retirements, leases) in one serialized transaction. There is one reservation/hold owner: existing Settings accounting handler logic is reused against this ledger authority, not kept as a second hold authority. Validate fence + preconditions at commit; **a passed token is not authority in a separate Settings handler unless Settings persists/owns the current generation or shares the authority transaction**. Use existing fault hooks; Stow/OpenCode/provider remain external adapters with precondition/idempotency and explicit unknown reconciliation. Best portable embedded fit; no service dependency; testable with two real processes and fault injection. | **M / M** — schema and versioning, effect state machine, Settings-accounting migration to the ledger, adapter readback and crash-window tests; poisoning/uncertainty semantics need careful proof. | Single physical host; requires #456 target-storage qualification before authority; no physical/power/host-loss/rollback protection; cross-host needs parity/adapter work; cannot make non-idempotent external effects exactly-once; backup/restore must preserve and validate generation/freshness; existing production Settings/Stow paths remain separate/unfenced until integrated. |
| **2** | **Bind Stow HEAD CAS writer fence to owner generation (workspace adapter)** | Reuse/extend [`runtime/stow/workspace-writers.mjs`](../../runtime/stow/workspace-writers.mjs): include owner generation in writer identity/HEAD state, require it on staged/published candidates and drain, keep conditional ETag CAS, cancellation intents and stop evidence. Already proven shape for stale ETag refusal and zero recovery PUTs; good as the workspace adapter in option 1. | **S–M / M** — mostly head/writer schema and generation plumbing; must not break #464 recovery fixtures. | Fences workspace objects only; mutable HEAD is not an accounting/wake authority; not atomic with conversation/Settings; Stow v1 has no tenant namespace/freshness floor; native/writer stop evidence still required. Not sufficient alone for #452/#459. |
| **3** | **Real PostgreSQL service behind the same authority port** | Same owner/effect schema using PostgreSQL row locking/transactions with `fsync=on`, real WAL/directory sync, multi-process access; service supervision, auth, backup/replication discipline. | **L / M–H** — packaging, initdb/auth/socket isolation, upgrades, backup/restore, WAL retention and target-storage qualification. | New service burden on standalone host; still requires #456 qualification and #455 independent custody/freshness; no authority from "real DB" alone; operational complexity; consider only if embedded SQLite fails or service is explicitly acceptable. |
| **4** | **Subordinate durable outbox/witness log** | Separate append/temp+fsync+rename+dir-fsync log (pattern already used by managed-Stow authority/snapshot store) for external effect evidence or late receipts, subordinate to one authority with bounded compaction. | **M–H / M–H** — two authorities unless clearly derived; replay/compaction/repair and ordering against main ledger. | Cannot be the primary fence without duplicating authority; stale/divergent outbox risk; same host doesn't resist rollback/physical loss; only worthwhile for external operator evidence/audit or as #455 bridge. |
| **5** | **OS/process locks, PID files or TTL leases only** | `flock`, systemd single-instance, PID token, lease expiry/leader election. Cheap and useful as liveness/accidental-overlap guard. | **XS–S / H as safety** — simple code but unsafe assumptions (PID reuse, paused processes, clock skew, lease partition, lock inherited/ignored). | Cannot provide split-brain safety or durable generation; a paused old owner can still commit after lease expiry. Retain `flock` only as defense-in-depth with an explicit persisted generation check at commit. Not acceptable for #452/#459. |
| **6** | **Independent custody / external monotonic authority (#455/#456)** | Separately held signed/append-only tenant freshness floor, freeze receipt, stopped-writer generation, keys and verifier; paired/offline host; required alongside any local authority for host loss, rollback and authority transfer. See [custody options](455-custody-options.md). | **L / M–H operational** — two-channel/offline or paired-host operations, key custody and independent holder trust. | Not implementable as a local test; synthetic floor is not independent custody; #456 target storage and #459/#460/#461 contracts gate real use. Required before any cutover or recovery claim. |

**Recommendation.** Specify and qualify option 1 as the portable fenced
authority contract using the checked SQLite ledger, with all fenced state —
including scoped Settings accounting — in one checked-ledger transaction so
there is one reservation/hold owner. Stow is the external workspace adapter;
option 2 binds its writer/HEAD fence to owner generation, and until then Stow
is only precondition+reconciliation fenced. Keep option 5 only as liveness
defense. Keep options 3/4 as fallbacks until option 1's protocol and crash
matrix are proven. Treat option 6 as a hard dependency for real host-loss/
rollback/cutover authority, not something a local slice can qualify.

## 6. Reconciliation protocol for already-dispatched effects

### Effect record lifecycle

```text
intent ──(durable+synced)──▶ dispatched ──▶ committed
                                   ├────▶ failed (proved not accepted)
                                   └────▶ unknown (hold retained; readback retry)
```

- The **dispatch marker** transitions to `dispatched` in a durable transaction
  with the checked directory barrier **before** the adapter call. The marker
  includes scope, owner generation/fence, effect kind, original operation ID,
  reservation/parent/revision identity, idempotency key, request digest and
  adapter target.
- Only one `effectKey` is accepted at a time; conflicting digest/amount/scope
  refuses. `committed` records a result digest/receipt; replay returns it.
- The external adapter is never assumed transactional with the local ledger.
  `unknown` is a first-class persistent state with the original operation ID,
  not a retry-triggering error.

### Successor reconciliation protocol

1. **Take over durably.** Acquire `generation + 1` by atomic CAS/transaction on
   the checked ledger; mark predecessor retired/fenced. Refuse to start if the
   ledger is poisoned, corrupt, wrong-scope or the expected predecessor
   generation is unavailable.
2. **Startup sweep with no traffic and no prompts.** Enumerate effect records
   whose owner generation is older than current and state is `dispatched` or
   `unknown`, plus held reservations/wakes. Do not send prompts, HTTP writes,
   reservation/release calls or workspace PUTs during this sweep.
3. **Committed locally?** If an authoritative commit/receipt already exists for
   the effect identity, finalize/replay it exactly; never reapply usage, release,
   wake or workspace publication.
4. **Query adapter by original identity, read-only.** Use only stable keys:
   - **Settings ledger:** reservation/date/operation owner rows,
     `usage-source:<conversation,session,source>`, aggregate and retirement
     keys in a read transaction; idempotent reserve/usage/release retry can be
     issued only under the current fence and still respects original date and
     amount conflict rules.
   - **Stow workspace:** [`reconcileWorkspaceEdit`](../../runtime/stow/workspace-writers.mjs)
     with candidate/parent IDs, head revision, writer owner/completed receipts
     and verified ancestry/blob lengths; never a recovery PUT; stale conflict
     retained.
   - **OpenCode session:** message ID `msg_<reservationID>` and synthetic
     context/log readback; the #464/#757 fixtures show original prompt/session
     recovery, but no general cancellation or provider guarantee.
   - **Provider/upstream charge:** only if the adapter exposes a receipt/query
     keyed by the operation ID; otherwise remain unknown. Unknown price/cost
     stays held.
5. **Proven committed → reconcile once.** Under the current generation, write a
   reconciliation receipt/result binding the original operation identity and
   upstream evidence, atomically with its wake/settlement/usage decision where
   applicable. Usage counts once on the original UTC date/scope; release a hold
   only if existing matching-owner/acknowledged-release rules allow; unknown
   cost remains held.
6. **Proven not started/not accepted → safe release or new attempt.** Only when
   the adapter provides a proof that the effect cannot later occur may the hold
   be released or a fresh attempt be started. Use a new attempt ID or a clearly
   separated attempt field under the original operation; never blindly resend
   the ambiguous call.
7. **Unresolved → keep visible and retry readback only.** Preserve the original
   operation record, hold and `unknown` reason; retry readback with bounded
   backoff; expose an operator resolution path. Do not release, charge twice,
   overwrite a replacement's state or turn unknown into success.
8. **Late completion from a retired owner.** The adapter/authority refuses any
   mutation carrying the stale generation. If the retired process's reply
   arrives with evidence of an already-committed old effect, the current owner
   may validate that evidence against the original effect identity and attach
   it idempotently; it cannot advance replacement state, settle a replacement
   hold or trigger a new request. Existing activation-local dispatch/reply
   fences remain necessary but are not sufficient.

### Reconciliation limits by adapter

| Adapter | Readback/idempotency available today | Limit |
| --- | --- | --- |
| Settings reservation/usage/release | Durable row keys by conversation, reservation, date, source; idempotent retry and wrong-date/wrong-attempt refusal; retirement records. | No owner generation in request/keys; stale generation check must be added at commit. Unknown upstream HTTP effect before local commit stays unknown until readback. |
| Stow workspace edit/check/native | Conditional HEAD ETag CAS, revision/ancestry verification, writer queue/completed receipts, stop evidence; zero recovery PUTs. | Workspace only; mutable HEAD; not atomic with Settings/conversation; native stop/unknown limits remain. |
| OpenCode prompt/session | Deterministic `msg_<reservationID>` and session context/log. | Sent prompt cannot be cancelled by local fence; provider/LLM usage may be unknown; replacement must not resend. |
| Provider/billing | Existing usage/settings records and operator reconciliation. | No general upstream idempotent receipt/query proved; exactly-once impossible; unknown holds are honest. |
| Wake/observation | Durable wake in same transaction for supported kinds; startup sweeps; late completion cannot rewrite replacement wake. | Only 3/13 standalone lifecycle kinds supported; ten refused; no general dispatched-effect ledger yet. |

## 7. What requires external or independent custody (#455 / #456)

Local durable generation fencing is necessary but not sufficient for the
sovereignty gate. The following remain outside a local slice:

- **#456 authoritative storage semantics:** repeated Linux ext4 guest resets
  with the checked directory-fsync barrier are evidence for one profile, not a
  proof of ENOSPC/EIO handling, kill between `COMMIT` and directory fsync,
  host crash, physical device/power loss, backup/restore with unresolved holds
  or arm64. The authoritative store choice and storage fault matrix remain
  gate-owned; no production schema/authority migration before that.
- **#455 independent custody/freshness floor:** an independently held monotonic
  floor and verifier outside the runtime host/agent/Cloudflare, bound to the
  authoritative store generation, tenant/workspace scope, freeze receipt,
  stopped-writer evidence, acknowledged receipt/wake high-water, deletion and
  retention bounds, and separately delivered recovery keys. Without it, an old
  snapshot with a valid old generation can be restored and write as current,
  and host loss cannot be detected. Local generation counters reset on restore;
  the external floor is what detects rollback.
- **Identity and keys (#460/#461):** authenticated tenant mapping, scope/key
  lineage, rotation and forced reauthentication across host migration; local
  synthetic tokens do not establish migration parity or independent key
  custody.
- **Cross-host ledger parity (#459):** exact scoped hold/source/aggregate/
  retirement behavior across hosts and Worker process-loss parity are open;
  local SQLite injection is not a provisioned standalone Settings authority.
- **Freeze and cutover:** before any cutover, freeze ingress/new writes, fence
  the old writer generation, issue a freeze receipt, reconcile all unknown
  dispatched effects and retain holds; never reopen an old snapshot as a
  second writer. This is the [#455/#456/#459](../roadmap.md#hybrid-execution)
  gate, not part of a fixture slice.

## 8. Next implementable slice (bounded reference only)

**Proposed reference ID:** `PORT-3-FENCING-REFERENCE` (fixture/reference
contract; no production runtime wiring, no Settings/Stow/conversation behavior
change, no authority or roadmap claim).

### Scope

- Add isolated reference modules/tests under
  `bench/hybrid/standalone/` and test-only fixtures that reuse the existing
  [checked ledger](../../scripts/standalone-workspace-ledger.ts), barrier fault
  hooks, [scoped storage](../../scripts/standalone-conversation-storage.ts),
  [Stow writer/reconciliation](../../runtime/stow/workspace-writers.mjs),
  [Settings accounting handler](../../src/settings-usage-ledger.ts) and
  [qualification oracle](../../test/helpers/qualification-ledger.ts). Do not
  wire into `src/` or `scripts/standalone-session-admission.ts` and do not
  change defaults/dispatch.
- Define a versioned reference contract for owner/fence and effect records,
  transaction API (including commit-time current-generation and precondition
  check), effect adapter interface (dispatch with idempotency key, read-only
  reconcile, stale refusal), and the startup sweep.
- Include synthetic adapters for Settings, Stow/workspace, OpenCode-style
  prompt and a provider-style effect with and without idempotent readback so
  the unknown boundary is explicit.
- Use real child processes and control hooks at each barrier; Linux runs the
  `flock` path; Darwin runs the non-flock process subset and must state skipped
  Linux-specific cases rather than claiming parity.

### Acceptance tests (concrete)

| ID | Scenario | Required assertions |
| --- | --- | --- |
| **T1 · allocation & monotonicity** | Two processes contend to open/claim one scope; close and reopen; attempt reuse/lower/foreign generation. | Exactly one generation advances per contested step; loser gets typed stale/busy refusal with zero mutations; reopen allocates successor without reset; ledger/owner record and directory fsync ordering recorded via hooks. |
| **T2 · crash/pause at every window** | Child killed at W0–W5: before intent commit, after reserve/fence commit before dispatch marker, after dispatch marker before adapter call, after synthetic adapter accepts before completion commit, after completion commit before ACK; successor opens. | No duplicate prompt/usage/PUT/wake; committed operations replay exact result; unknown dispatched effects remain held with original operation ID; accepted usage counts once on original date; Stow HEAD/ancestry has one logical effect; wake survives/rearms as specified. |
| **T3 · stale generation direct-writer refusal in reference contract** | Exercises the reference authority/adapter contract only, using synthetic adapters or explicitly wrapped handlers. Old generation process pauses after capturing a valid-looking fence token, ETag, operation ID and date; successor takes generation+1; old process bypasses convenience helpers and directly invokes the reference authority's public commit/transaction API plus wrapped synthetic Settings `/usage`/`/release`, Stow HEAD PUT and prompt with the old token. "Bypasses helpers" means bypassing in-process convenience wrappers, not the commit-time guard; a raw unwrapped ledger write is outside this contract and remains unfenced. Include a negative control showing an unwrapped separate store without persisted generation/shared transaction accepts the old generation (W10). | Reference ledger wrapper/adapters refuse every stale write at commit/precondition with typed stale error; reference ledger bytes, synthetic Settings accounting inventory, Stow fixture HEAD/objects and prompt count are unchanged; replacement state/receipt/hold unchanged; read-only lookup of original operation still works. Production Settings handler, Stow writer and raw standalone-workspace-ledger remain unfenced in production until integrated. |
| **T4 · late ack and retired accounting** | Old dispatched request resolves after takeover; duplicate usage replay; wrong-date/wrong-generation release; unknown cost. | Late reply cannot mutate replacement state/wake/hold; successor reconciles original evidence once; duplicate source counts once on original day; wrong-date/wrong-generation release refused with unchanged inventory; unknown price remains held and visible after reopen. |
| **T5 · startup sweep without traffic** | Reopen a ledger containing committed, not-started and unknown dispatched effects. | Sweep sends zero HTTP writes, zero prompts and zero workspace PUTs; classifies committed and reconciles idempotently; proves not-started only when adapter contract guarantees it; unknown stays unknown; zero duplicate reservation/usage/retirement or recovery PUTs. |
| **T6 · barrier fault/poison** | Inject directory fsync failure after commit on fence allocation, dispatch marker and completion; inject pre-commit error and simulated ENOSPC/EIO. | Post-commit failure poisons handle and refuses queued callbacks/reads/writes without retry; reopen preserves committed intent/unknown and reconciles once; pre-commit error rolls back with no effect; no automatic retry; real Linux ENOSPC/EIO remains #456 work. |
| **T7 · clock/lease/PID negatives** | Jump wall clock backward/forward, pause owner beyond any lease TTL, reuse PID/stale lock file, expire lease candidate. | Old generation still refused at commit; lease/time/PID alone can never create second active owner or authorize effect; only durable generation CAS does; two active owners are unreachable by construction and test. |
| **T8 · stale snapshot local negative** | Restore a copied older ledger directory with valid old generation; compare against a locally supplied higher expected generation/floor fixture. | With no external floor, local snapshot can appear valid (declared negative boundary); with a newer expected floor supplied, activation/effect refuses before ACK/writes; no claim that this replaces #455 independent custody or #456 durability. |
| **T9 · adapter unknown boundary** | Synthetic provider adapter has no idempotent readback and crashes after accept. | Effect stays unknown and held after takeover; no auto-resend, no release, no double charge; operator-visible record names original operation; an adapter with idempotent readback resolves to one committed result. |

The reference slice exercises only its reference authority/adapter contract
with synthetic adapters or explicitly wrapped handlers. Production Settings
handlers and the Stow writer have no owner-generation check today, and the raw
`standalone-workspace-ledger` has no owner-generation concept; the reference
ledger wrapper enforces the fence at commit.

### Invariant-to-test mapping

| Invariant | Acceptance tests |
| --- | --- |
| F1 single active owner | T1, T7 |
| F2 monotonic durable allocation | T1, T8 |
| F3 commit-time generation check | T2, T3, T4, T7 |
| F4 durable intent before effect | T2, T5, T9 |
| F5 stale refusal and read-only evidence | T3, T4, T5 |
| F6 idempotent completion | T2, T4, T5, T9 |
| F7 takeover preserves uncertainty | T2, T4, T5, T9 |
| F8 no clock or lease authority | T7, T8 |
| F9 adapter obligation | T2, T3, T5, T9 |
| F10 uncertainty is sticky | T2, T6 |

**Expected local commands for the slice (when implemented):**
`bun test tests/standalone-workspace-ledger.test.ts tests/standalone-workspace-ledger-barrier.test.ts <new fenced-reference tests>`
on Linux for `flock`/child cases plus Darwin non-flock subset, `bun run check:strict-types`,
scoped ESLint, lint-ratchet, DRY/telemetry/size/config. No hosted CI or gate
transition follows from local passes.

## 9. Hard limits and open decisions

**Hard limits to state in every handoff**

- Exactly-once external delivery is impossible without upstream idempotency or
  readback. The achievable property is: at most one authoritative commit per
  effect identity, no blind resend after a durable dispatch marker, and an
  explicit retained unknown when the upstream outcome cannot be proved.
- A local generation fence in one private directory does not prove physical
  durability, survive host/disk loss, detect rollback to an older snapshot or
  defeat a compromised OS/root. #456 and #455 remain required for those.
- `flock`, PID files, systemd single-instance and wall-clock TTL leases are
  not safety fences; keep them as liveness defense only.
- Selected design places scoped Settings accounting with conversation/wake/
  effect/owner state in one checked ledger, so there is one reservation/hold
  owner and one commit boundary. Any unmigrated separate store is only
  precondition+reconciliation fenced and cannot refuse stale generations at
  commit until it owns the current generation or shares the transaction (W10).
- No production runtime/schema/default/dispatch change, no fleet or hosted
  claim, no roadmap gate change in this investigation. #456 remains hard hold;
  #457 stays gated; current store remains authoritative.
- Existing local evidence is synthetic and mostly Darwin arm64; Linux guest
  reset, flock/controller and hosted CI evidence belong to their recorded
  workstreams and must not be generalized to physical storage or cross-host
  parity.

**Open decisions for #452/#459 leads**

1. Confirm option 1 (all fenced state, including scoped Settings accounting,
   in the single checked SQLite ledger) as the reference authority contract,
   or record a separate decision selecting a PostgreSQL service/profile as the
   target authority.
2. Fix the fence scope granularity: per tenant/agent Settings ledger,
   per conversation, per workspace, or hierarchical scope with explicit
   parent/child generation rules.
3. Confirm the adapter contract for OpenCode/provider effects (what
   idempotency key and readback each exposes) and the operator resolution
   policy/UX for effects that remain unknown indefinitely.
4. Decide whether the workspace writer fence (#2) is bound to the owner
   generation now and how the Stow HEAD schema change is versioned without
   breaking #464 recovery.
5. Define how the #455 independent floor binds the authoritative store
   generation/freeze receipt/stopped-writer evidence and what freshness check
   is required before any restore/cutover.

## Sources read

- Issues [#452](https://github.com/chester-hill-solutions/cf-opencode/issues/452) and
  [#459](https://github.com/chester-hill-solutions/cf-opencode/issues/459) comments,
  [PORT rows](../roadmap.md#hybrid-execution) and
  [sovereignty exit map](../sovereignty-exit-map.md).
- [`scripts/standalone-workspace-ledger.ts`](../../scripts/standalone-workspace-ledger.ts),
  [`scripts/standalone-conversation-storage.ts`](../../scripts/standalone-conversation-storage.ts),
  [`tests/standalone-workspace-ledger-barrier.test.ts`](../../tests/standalone-workspace-ledger-barrier.test.ts),
  [`bench/hybrid/standalone/pglite/journal/`](../../bench/hybrid/standalone/pglite/journal/).
- [`runtime/stow/workspace-writers.mjs`](../../runtime/stow/workspace-writers.mjs),
  [`bench/hybrid/storage/workspace-lifetime.ts`](../../bench/hybrid/storage/workspace-lifetime.ts),
  [`bench/hybrid/storage/locked-owner.mjs`](../../bench/hybrid/storage/locked-owner.mjs),
  [`bench/hybrid/standalone/portable-locked-turn.mjs`](../../bench/hybrid/standalone/portable-locked-turn.mjs),
  [`bench/hybrid/standalone/portable-turn-controller.mjs`](../../bench/hybrid/standalone/portable-turn-controller.mjs).
- [`src/conversation/budget-reservations.ts`](../../src/conversation/budget-reservations.ts),
  [`src/settings-reservations.ts`](../../src/settings-reservations.ts),
  [`src/settings-usage-ledger.ts`](../../src/settings-usage-ledger.ts),
  [`scripts/standalone-session-admission.ts`](../../scripts/standalone-session-admission.ts),
  [`tests/qualification-ledger.test.ts`](../../tests/qualification-ledger.test.ts),
  [`test/helpers/qualification-ledger.ts`](../../test/helpers/qualification-ledger.ts),
  [#452 qualification](port-452-qualification.md),
  [#456 boundary](456-durability-investigation.md),
  [#455 custody options](455-custody-options.md).
