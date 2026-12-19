# #458 wake index and host-neutral dispatcher decision slice

Date: 2026-12-19. Base: `d573a91e17a6fcc85c2468fcdf3a36f9e3ba7ddd`.
Branch: `delivery/458-wake-index-p0` (local worktree commit; parent opens PR).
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
  wake rows: missing or token/time-mismatched rows are removed, stale generation
  or owner nonce rows are refreshed only by the current exclusive ledger owner,
  and malformed rows fail closed. With `authorizedConversationKeys`, rows for
  unregistered hashes are skipped and never returned, opened or deleted.
  `discoverDueStandaloneConversationKeys` maps only authorized hashes back to
  host keys for zero-traffic discovery.
- `scripts/standalone-fetch.ts` scans authorized due keys before opening actors
  and opens due bindings first. Existing validation still runs before any scan;
  unregistered bindings are not opened or woken by another key's index row.

### Host-neutral dispatcher decisions and bounded unknown retry

- `src/conversation/job-policies.ts` holds the single 13-kind capability table
  with a compile-time exhaustiveness assertion; `scripts/standalone-session-jobs.ts`
  re-exports the same table and keeps the three supported kinds
  (`turn:observe`, `admission:retry`, `recovery:wake`) and the ten refusals
  owned by #487. Unsupported kinds still refuse before admission.
- `src/conversation/dispatcher.ts` adds pure host-neutral decisions for due,
  token, owner, wake fence, unknown-observation retry cap and Worker job claims.
  The standalone recovery path uses `decideDueWake` and
  `decideUnknownObservation`; the Worker `ConversationScheduler` claim
  transaction uses `decideJobClaim`; index reconciliation uses
  `decideWakeFence`.
- Unknown receipt observation retains the bounded 2 s renewal but now stops at
  the fifth attempt with `unknown-stop`. The stopped path acknowledges only its
  own token, schedules no replacement wake and leaves the dispatched hold and
  its `unknown`/reconcile-before-retry status intact for operator reconciliation.
- Process-local activation still shares one opening promise and timer. It now
  sits over the checked ledger's exclusive owner fence and generation: a stale
  fence/generation acknowledgement is refused, and the current owner refreshes
  the index generation on scan. Real process death is still exercised by the
  existing SIGKILL fixture; a new regression discovers the index after a
  SIGKILL-before-dispatch child without opening the conversation first.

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
- `scripts/portability/licenses.ts`
- `bench/hybrid/standalone/product-source.mjs`
- `bench/hybrid/standalone/verify-portable-container.mjs`
- `tests/standalone-session-wake-index.test.ts` (new)
- `tests/standalone-session-jobs.test.ts`
- `tests/standalone-wake-startup.test.ts`
- `tests/conversation-job-descriptors.test.ts`
- `tests/portability-offline.test.ts`
- `test/conversation-jobs.test.ts`
- `docs/evidence/458-wake-index-dispatcher.md` (this file)
- `TODO.md` (`PORT-2-WAKE-INDEX`)

## Local checks (macOS arm64, Bun 1.4.4)

- Cache-backed installs: `bun install --frozen-lockfile --ignore-scripts --offline`
  and `bun install --cwd runtime/opencode --frozen-lockfile --ignore-scripts --offline`
  succeeded from cache.
- Focused Bun suite (job descriptors, standalone session jobs, new wake index,
  wake startup, conversation storage, owner, ledger, ledger barrier, routes,
  portable admission, standalone fetch, portability offline, work register):
  **124 passed, 0 failed, 3557 assertions across 13 files** (including
  work-register 5 passed). Command used `bun --no-env-file --no-install test`
  with those paths.
- `bun run test:workers test/conversation-jobs.test.ts`: **12 passed**,
  including the new host-neutral dispatcher conformance case.
- `bun run typecheck`: **passed** (probe builds plus all TypeScript projects and
  runtime/opencode typecheck).
- `bun run check:strict-types`: **189 existing diagnostics, no new debt**.
- `bun run check:lint-ratchet`: **1721 files, 861 existing identities, no new
  debt**.
- Scoped ESLint `bunx --no-install eslint ... --max-warnings 0` on the new and
  changed policy, dispatcher, standalone storage/jobs/recovery/index/fetch,
  portability license/list, and focused test files: **passed**. ESLint on
  `src/conversation/scheduler.ts` and `test/conversation-jobs.test.ts` reports
  only their pre-existing baseline diagnostics (16 warnings, 0 errors; no new
  identities in lint-ratchet).
- `bun run check:dry`: **passed** (`40: 48 clones/406 lines; 50: 30/270`).
- `bun run check:telemetry`: **passed** (8 required spans, 38 lifecycle events,
  no Sentry; vendor OTel census remains advisory).
- `bun run check:file-size`: **passed** (4 existing files over 800 lines; no
  growth).
- `bun run check:config`: **passed** (`wrangler.jsonc` agrees with
  `wrangler.test.jsonc`).
- `bun run check:tenancy-boundaries`: **passed** (456 files, 14 allowlisted
  legacy sites, 0 violations).
- `bun --no-env-file --no-install scripts/portability/boundaries.ts`: **passed**
  (worker 424, portable 162, guest 23, admission 152 and 45 public declaration
  files, 0 violations).
- Offline bundle license audit on a freshly built disposable storage probe
  metadata: **passed** (11 first-party sources, MIT, no npm runtime dependency).
- `git diff --check`: **passed**.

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
- The Worker and standalone adapters share the pure decision core for due,
  token, fence, unknown-cap and claim decisions, but Worker work execution and
  its domain observation retry policy remain separate; the standalone unknown
  lifetime cap is not yet wired into the Worker observation scheduler. Full
  Worker/standalone dispatcher unification remains open.
- Index keys share the existing `kv` table under `wakeIndex:`; migration to a
  dedicated schema version or typed table, malformed-index upgrade handling,
  and larger-scale bounded discovery are open decisions for #801/#802/#807.
- The ten unsupported lifecycle kinds remain refused by #487 ownership. No
  host parity claim is made for those kinds.

## Next

Parent opens the PR and runs Linux PR CI on the branch. Control Plane/Storage
own independent review and the follow-up decisions above (legacy wake index
backfill, Worker observation retry cap, dispatcher unification) after the
standing #456/#455/#452/#459 holds. No gate transition or authority transfer is
proposed by this slice.

## Done when

An authorized preconfigured key is discovered from the durable bounded index
with zero traffic while unregistered keys are not discovered, opened or leaked;
index overflow refuses atomically; stale generation/token acknowledgements are
refused; SIGKILL recovery still yields one logical effect; unknown observation
retries stop at the lifetime cap retaining the hold; the 13-kind table is
compile-time exhaustive and refuses ten unsupported kinds before admission; and
Worker/standalone dispatcher decision conformance plus focused/quality checks
pass locally.
