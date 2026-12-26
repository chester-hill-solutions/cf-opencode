# #458 wake index and host-neutral dispatcher decision slice

Date: 2026-12-19. Base: `7ce5b06b2f068bcb2a03d496f3616d48fd18d5f6` (rebased from
`d573a91e17a6fcc85c2468fcdf3a36f9e3ba7ddd`; #843 preserved).
Branch: `delivery/458-wake-index-p0` (local worktree commits; parent opens PR).
Parent: #458 under #452. This is a bounded local/portable slice only. **#456
remains a hard authority hold** and the current store remains authoritative.
#455 custody and #459 fencing holds remain. No Cloudflare surface, binding,
dependency, deployment, credential, spending, roadmap gate or production
authority changed. No hosted CI ran for this revision.

## What changed

### Durable due-key wake index

- `scripts/standalone-session-wake-index.ts` adds a bounded private index under
  the existing checked ledger `kv` table at raw keys
  `wakeIndex:<sha256(conversation key)>:<kind>`. Rows carry only the hash,
  supported kind, wake token, due time, ledger generation and owner nonce; raw
  conversation keys are never stored or returned. Scoped conversation
  transactions still hide the index from normal conversation `list`/`get`.
- `scripts/standalone-conversation-storage.ts` attaches the index writer to the
  scoped transaction so state and wake publication, replacement, token-checked
  acknowledgement and transaction-bound `cancelQueuedAdmission` update the
  index in the same checked commit. A new key beyond 256 entries refuses with
  `StandaloneWakeIndexOverflowError` and rolls back state and wake together;
  updates to an existing key at capacity are allowed.
- `scanStandaloneWakeIndex` reconciles bounded index rows against their durable
  wake rows: missing or token/time-mismatched rows are removed, a stale owner
  nonce at the same generation (and stale generation) is refreshed only by the
  current exclusive ledger owner, and malformed rows fail closed. **Malformed
  key or entry bodies fail closed globally**: structural validation runs before
  any authorized-key filter, so a malformed row under an unregistered hash also
  refuses scans for other authorized keys rather than being silently ignored.
  Valid unregistered rows are skipped untouched and never returned, opened or
  deleted. `discoverDueStandaloneConversationKeys` maps only authorized hashes
  back to host keys for zero-traffic discovery.
- `scripts/standalone-fetch.ts` scans authorized due keys before opening actors
  and opens due bindings first, using the earliest due time per conversation
  when multiple due kinds exist. Existing binding validation still runs before
  any scan; unregistered bindings are not opened or woken by another key's index
  row.
- `cancelQueuedAdmission(token?)` is transaction-bound and token-checked when a
  caller supplies the expected wake token; matching/mismatched behavior is
  tested. The production `BudgetReservationJobsPort` caller currently omits the
  token: `markDispatched` cancels the queued admission inside the same
  serialized state+wake transaction that just marked the matching hold
  dispatched, so no intervening writer can replace that wake. This is
  documented at the caller and tested at the jobs boundary; caller-level token
  threading remains open.

### Host-neutral dispatcher decisions and bounded unknown retry

- `src/conversation/job-policies.ts` holds the single 13-kind capability table
  with a compile-time exhaustiveness assertion; `scripts/standalone-session-jobs.ts`
  re-exports the same table and keeps the three supported kinds
  (`turn:observe`, `admission:retry`, `recovery:wake`) and the ten refusals
  owned by #487. Unsupported kinds still refuse before admission.
- `src/conversation/dispatcher.ts` provides pure decision functions and exact
  conformance cases. **Exact wiring (no full host parity claim):**
  - `decideJobClaim` is wired into the Worker `ConversationScheduler` claim
    transaction in `src/conversation/scheduler.ts`. This is the only shared
    decision the Worker adapter invokes.
  - `decideDueWake` is wired into standalone `retryAdmission` and
    `currentObservation` with the actual transaction token/owner booleans.
  - `decideWakeFence` is wired into standalone wake-index reconciliation.
  - `decideUnknownObservation` is wired into standalone `prepareObservation`.
  Worker execution and its domain observation retry policy remain Worker-owned;
  due/token/owner/fence/unknown decisions are currently wired only in the
  standalone adapter and wake index. Existing Worker conversation-jobs tests
  exercise the actual Worker claim path; pure conformance tests cover the shared
  decision table without claiming Worker parity for unwired decisions.
- Unknown receipt observation retains the bounded 2 s renewal: **five retry
  renewals** schedule `unknownRetries` 1 through 5 and return `unknown`; the
  **sixth unresolved observation** returns `unknown-stop`. That stopped path
  acknowledges only its own token, schedules no replacement wake, and leaves
  the dispatched hold and its `unknown`/reconcile-before-retry status intact for
  operator reconciliation.
- Process-local activation still shares one opening promise and timer. It sits
  over the checked ledger's exclusive owner fence and generation: a stale
  fence/generation acknowledgement is refused, and the current owner refreshes
  the index generation on scan. Real process death is exercised by the existing
  SIGKILL fixture; a regression discovers the index after a SIGKILL-before-dispatch
  child without opening the conversation first.
- `scripts/standalone-session-wake-scheduler.ts` now has direct focused tests
  for the bounded one-shot next-due timer, coalesced concurrent rescan requests,
  failed-sweep error re-arm, and one startup-error callback.

## Files changed

- `src/conversation/dispatcher.ts` (new)
- `src/conversation/job-policies.ts` (new)
- `scripts/standalone-session-wake-index.ts` (new)
- `scripts/standalone-conversation-storage.ts`
- `scripts/standalone-session-jobs.ts`
- `scripts/standalone-session-recovery.ts`
- `scripts/standalone-fetch.ts`
- `src/conversation/job-descriptors.ts`
- `src/conversation/scheduler.ts`
- `src/conversation/budget-reservations.ts` (caller documentation only)
- `scripts/portability/licenses.ts`
- `bench/hybrid/standalone/product-source.mjs`
- `bench/hybrid/standalone/verify-portable-container.mjs`
- `tests/standalone-session-wake-index.test.ts` (new)
- `tests/standalone-session-wake-scheduler.test.ts` (new)
- `tests/standalone-session-jobs.test.ts`
- `tests/standalone-wake-startup.test.ts`
- `tests/conversation-job-descriptors.test.ts`
- `tests/portability-offline.test.ts`
- `docs/evidence/458-wake-index-dispatcher.md` (this file)
- `TODO.md` (`PORT-2-WAKE-INDEX`)

## Local checks (macOS arm64, Bun 1.4.4)

- Cache-backed installs: `bun install --frozen-lockfile --ignore-scripts --offline`
  and `bun install --cwd runtime/opencode --frozen-lockfile --ignore-scripts --offline`
  succeeded from cache.
- Focused Bun suite (job descriptors, standalone session jobs, wake index,
  wake scheduler, wake startup, conversation storage, owner, ledger, ledger
  barrier, routes, portable admission, standalone fetch, portability offline,
  work register): **131 passed, 0 failed, 3747 assertions across 14 files**
  (including work-register 5 passed). Command used `bun --no-env-file --no-install
  test` with those paths.
- New wake-index coverage includes malformed key/entry/version/kind/extra-field/
  owner-fence/token/time rows failing closed globally with no mutation or key
  leakage, token/time mismatch removal, same-generation stale owner-nonce refresh,
  replacement update/ack/cancel index assertions, token-checked cancel mismatch
  preservation, and barrier-injected acknowledgement rollback.
- `bun run test:workers test/conversation-jobs.test.ts`: **11 passed** on the
  unchanged Worker test file with the shared claim wiring.
- `bun run typecheck`: **passed** (probe builds plus all TypeScript projects and
  runtime/opencode typecheck).
- `bun run check:strict-types`: **189 existing diagnostics, no new debt**.
- `bun run check:lint-ratchet`: **1724 files, 861 existing identities, no new
  debt**.
- Scoped ESLint `bunx --no-install eslint ... --max-warnings 0` on the new and
  changed policy, dispatcher, standalone storage/jobs/recovery/index/fetch,
  portability license/list, and focused test files: **passed**.
  `src/conversation/scheduler.ts` and `src/conversation/budget-reservations.ts`
  report only their pre-existing baseline diagnostics; lint-ratchet confirms no
  new identities.
- `bun run check:dry`: **passed** (`40: 48 clones/406 lines; 50: 30/270`).
- `bun run check:telemetry`: **passed** (8 required spans, 38 lifecycle events,
  no Sentry; vendor OTel census remains advisory).
- `bun run check:file-size`: **passed** (4 existing files over 800 lines; no
  growth).
- `bun run check:config`: **passed** (`wrangler.jsonc` agrees with
  `wrangler.test.jsonc`).
- `bun run check:tenancy-boundaries`: **passed** (457 files, 14 allowlisted
  legacy sites, 0 violations).
- `bun --no-env-file --no-install scripts/portability/boundaries.ts`: **passed**
  (worker 425, portable 163, guest 23, admission 153 and 45 public declaration
  files, 0 violations).
- Offline bundle license audit on a freshly built disposable storage probe
  metadata: **passed** (11 first-party sources, MIT, no npm runtime dependency).
- `git diff --check`: **passed** (trailing blank line at EOF removed).

## Limits and open decisions

- Local synthetic SQLite/reference evidence only. No Linux/QEMU, hosted PR CI,
  real host, physical loss, backup/restore floor, container or independent host
  qualification; #456 authority hold unchanged.
- Activation dedupe remains process-local; the durable boundary is the existing
  exclusive checked-ledger owner fence/generation, not a new lease or authority
  grant. Cross-process concurrent ownership is refused; takeover after SIGKILL
  advances the generation and stale-fence writes are refused.
- The index is bounded to 256 entries per ledger and is maintained by this
  slice's schedule/ack/cancel path. Wake rows committed by an older binary
  without index rows remain discoverable only through the existing per-key
  startup sweep and become indexed on their next schedule; host-wide backfill
  and retention/archival policy are open.
- Malformed index rows fail closed globally even under an unregistered hash;
  this is deliberate corruption semantics, not per-key filtering. Valid
  unregistered rows are skipped untouched.
- `cancelQueuedAdmission(token)` supports token checking, but the production
  budget-reservation caller does not yet thread the expected wake token; it
  relies on the serialized state+wake transaction around `markDispatched`.
- The Worker adapter shares only `decideJobClaim`. Full Worker/standalone
  dispatcher unification and a Worker observation retry lifetime cap remain
  open; no Worker parity claim is made for due/token/owner/fence/unknown
  decisions.
- Index keys share the existing `kv` table under `wakeIndex:`; migration to a
  dedicated schema version or typed table, malformed-index upgrade handling,
  and larger-scale bounded discovery are open decisions for #801/#802/#807.
- The ten unsupported lifecycle kinds remain refused by #487 ownership. No
  host parity claim is made for those kinds.

## Next

Parent opens the PR and runs Linux PR CI on the rebased branch. Control
Plane/Storage own independent review and the follow-up decisions above (legacy
wake index backfill, caller-level cancel token threading, Worker observation
retry cap, dispatcher unification) after the standing #456/#455/#452/#459
holds. No gate transition or authority transfer is proposed by this slice.

## Done when

An authorized preconfigured key is discovered from the durable bounded index
with zero traffic while unregistered keys are not discovered, opened or leaked;
malformed index rows fail closed without mutation; index overflow refuses
atomically; replacement update and token-checked acknowledgement/cancellation
update or preserve the index with the wake; stale generation/token
acknowledgements are refused; SIGKILL recovery still yields one logical effect;
five unknown retries schedule and the sixth unresolved observation stops
retaining the hold; the 13-kind table is compile-time exhaustive and refuses ten
unsupported kinds before admission; and shared decision conformance, timer
behavior, focused/quality checks pass locally.
