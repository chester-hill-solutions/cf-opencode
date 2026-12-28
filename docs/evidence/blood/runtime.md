# Runtime gates, footprint, setup and GitHub ingress

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](review.md) · [Next](events.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 3629–4263.
Results and references to “current” apply to the revisions described below.

- [conversation Internet start/change decisions](#wave-added-on-2026-12-25-conversation-internet-startchange-decisions)
- [runtime use/exclusive gate decisions](#wave-added-on-2026-12-25-runtime-useexclusive-gate-decisions)
- [conversation workspace-revision decisions](#wave-added-on-2026-12-25-conversation-workspace-revision-decisions)
- [harness-feedback intake decisions](#wave-added-on-2026-12-25-harness-feedback-intake-decisions)
- [Startup and footprint](#startup-and-footprint)
- [lease-renewal step plan decisions](#wave-added-on-2026-12-25-lease-renewal-step-plan-decisions)
- [project setup profile and dependency graph decisions](#wave-added-on-2026-12-25-project-setup-profile-and-dependency-graph-decisions)
- [GitHub review-source validation and projection decisions](#wave-added-on-2026-12-25-github-review-source-validation-and-projection-decisions)
- [GitHub review webhook ingress decisions](#wave-added-on-2026-12-25-github-review-webhook-ingress-decisions)
- [alert source-aggregation decisions](#wave-added-on-2026-12-25-alert-source-aggregation-decisions)
- [GitHub review preview decisions](#wave-added-on-2026-12-25-github-review-preview-decisions)

## Migration notes

### Wave added on 2026-12-25 (conversation Internet start/change decisions)

A 108-scenario differential run compared the archived `git archive HEAD`
`src/conversation/internet.ts` (imports rewritten to this checkout's modules)
with the Blood-backed wrapper in the same Bun process using mocked container
handlers/inspect/intercepts, Durable Object exports, settings/platform/container
read seams and ordered effect logs. Returned start options/identities, field
order, errors and effects matched exactly (0 diffs) across workspace/provider
account/broker/malformed keys and getter reads, on/off/filtered/invalid
settings, browser required/optional/stripped/no-env/empty-env cases, native
support and hosted/inspect/intercept/handler failures, broker
token/policy/handler/intercept precedence, filtered HTTPS/HTTP/handler throws,
restricted/filtered existing labels/entrypoints, policy-change and
running-inspect/match/mismatch/invalid-policy/throwing provenance, and
`internetChanged`/`assertWarmInternet` changed/unchanged/restart-error paths.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `conversationInternetKeyPlan` (workspace) | 1.383 us | `conversationInternetBrowserPlan` (strip) | 3.379 us |
| `conversationInternetSupportGate` (ok) | 0.722 us | `conversationInternetStartupPlan` (filtered) | 2.164 us |
| `conversationInternetFilterPlan` (ok) | 0.945 us | `conversationInternetBrokerGate` (ok) | 1.128 us |
| `conversationInternetBrokerVerifyGate` (ok) | 0.591 us | `conversationInternetRunningGate` (inspect) | 0.781 us |
| `conversationInternetRunningVerify` (hash) | 0.747 us | `conversationInternetLabelMismatch` (match) | 0.944 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `workspaceStartupOptions` (unrestricted) | 5.905 us | 5.773 us | 0.98x |
| `internetChanged` (off, not running) | 9.136 us | 11.415 us | 1.25x |
| `assertWarmInternet` (off, matching) | 12.361 us | 13.069 us | 1.06x |

Workspace/provider-account/broker key classification, external-browser
required gate and ordered env key stripping, native container support gate,
startup broker/unchanged/restricted branch selection with off-mode detection
and filtered CA entrypoint, filtering/broker error precedence and ordered
effect plans, broker policy-change gate, running-policy inspect/hash/verify
gates and strict label-mismatch comparison now run in
`conversation_internet.blood`. TypeScript retains Durable Object
exports/container/handler reads and I/O, settings reads, `internetPolicy`
validation, `policyHash`/`sha256Hex` crypto, start-option object
construction/identity, error throws and async orchestration. Reused instead of
duplicating: `tenancy.blood` `parse_conversation_key_text` and
`conversation_key_value`, `images.blood` `broker_turn_key`,
`internet_policy.blood` policy types and `abi.blood` JSON/UTF-8 helpers. The
module adds no top-level wasm initialization.

Verification for this wave: `bun run build:blood` produced 15,770,517 bytes
(sha256 `b8cd5b00b506dc929c5bb43ed44318f6b265ee733a99f7d910f4a4ebd8677b17`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,222 tests (10 new); targeted `bunx vitest run
test/workspace-egress.test.ts test/internet-policy.test.ts` passed 10 tests /
2 files; `bun test tests` passed 1,406 tests / 185 files; `bun run
typecheck`, `bun run check:quality`, `bun run check:config` and `bun run
build:ui && bun run check:client-bundle` exited 0; `bun run test:workers` was
left to parent integration.

### Wave added on 2026-12-25 (runtime use/exclusive gate decisions)

A 504-scenario differential run compared the archived `git archive HEAD`
`src/conversation/runtime-gate.ts` with the Blood-backed wrapper in the same
Bun process under identical mocked operation timelines (deferred resolve/reject,
synchronous return, synchronous throw, snapshots after every call and flush, and
seeded random sequences of 8–35 concurrent calls). Getters (`activeUses`,
`exclusivePending`, `activityEpoch`), waiter start order, promise settlement
order, return values, rejection messages and synchronous state observations
matched exactly (0 diffs); every random trace ended drained at
`0/0` active uses and pending writers.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `runtimeGateAcquire` (use immediate) | 1.806 us | `runtimeGateAcquire` (use queued) | 1.822 us |
| `runtimeGateAcquire` (exclusive immediate) | 1.679 us | `runtimeGateAcquire` (exclusive queued) | 1.850 us |
| `runtimeGateRelease` (use reader batch) | 2.199 us | `runtimeGateRelease` (use writer) | 2.020 us |
| `runtimeGateRelease` (exclusive reader batch) | 2.125 us | `runtimeGateRelease` (exclusive writer) | 2.046 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `RuntimeUseGate.use` (immediate, awaited) | 0.113 us | 4.063 us | 35.9x |
| `RuntimeUseGate.exclusive` (immediate, awaited) | 0.098 us | 4.119 us | 42.2x |

Acquire precedence (immediate use/exclusive, queue fence, epoch increment),
pending-writer accounting, release transitions, FIFO writer and contiguous
reader-batch drain order, strict kind/state/queue validation and ordered
admitted-waiter plans now run in `runtime_gate.blood`. TypeScript retains the
Promise waiter resolvers, async operation invocation, try/finally release
orchestration and Waiter callback queue. Reused instead of duplicating:
`abi.blood` `read_json`/`write_text` helpers and
`conversation_admissions.blood` ordered JSON-object helpers (`ca_input_object`,
`ca_opt_field`, `ca_field_*`, `ca_member`, `ca_num_json`, `ca_bool_json`). The
module adds no top-level wasm initialization. A wrapper `use` or `exclusive`
crosses wasm twice (acquire and release), so the fixed JSON/wasm crossings
account for the ~4 us awaited wrapper cost, negligible against the container
and network I/O the gate guards. Removing the two original non-null assertions
also tightened `scripts/baselines/lint-ratchet.json` (2 stale identities
removed; no baseline raised).

Verification for this wave: `bun run build:blood` produced 15,870,086 bytes
(sha256 `c47b08181c095e527e4dbf65d6a802d75cceb5c03587c1b227a8d7fae5f89ddd`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,243 tests (3 new); targeted `bun test
tests/runtime-gate.test.ts tests/runtime-access.test.ts` passed 14 tests / 2
files; `bun test tests` passed 1,412 tests / 187 files; `bun run typecheck`,
`bun run check:quality`, `bun run check:config` and `bun run build:ui && bun run
check:client-bundle` exited 0; `bun run test:workers` was left to parent
integration.

### Wave added on 2026-12-25 (conversation workspace-revision decisions)

A 63-scenario differential run compared the archived `git archive HEAD`
`src/conversation/workspace-revision.ts` (imports rewritten to this checkout's
modules) with the Blood-backed wrapper in the same Bun process using mocked
store/admission seams, `reviewHead`/`credential` callbacks, deterministic
UUID/clock values and mocked remote-head fetches. Response status, headers,
exact body text, admission arguments, call order and thrown error names/codes
matched exactly (0 diffs) across 41 submit cases (valid and invalid revisions
including 64-char IDs, null/string remote heads and extra/missing fields; key
truthiness, empty/missing/non-string keys, replaceQueue and delivery variants;
absent/empty/string/number/array/object users; quoted/escaped/Unicode text;
missing/empty/null/number session IDs) and 22 verification cases (session and
binding precedence, pending/missing/invalid stored receipts, null/undefined and
mismatched review heads/trees, changed/unchanged/null remote heads with and
without a token, 404 and thrown fetch, thrown credential and thrown reviewHead).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `workspaceRevisionSubmitPlan` (proceed) | 8.070 us | `workspaceRevisionSubmitPlan` (invalid key) | 2.803 us |
| `workspaceRevisionSubmitPlan` (invalid revision) | 1.973 us | `workspaceRevisionSessionPlan` (continue) | 0.801 us |
| `workspaceRevisionSessionPlan` (reply) | 0.818 us | `workspaceRevisionReceiptPlan` (conflict) | 1.017 us |
| `workspaceRevisionReceiptPlan` (accepted) | 0.986 us | `workspaceRevisionReceiptPlan` (refused) | 0.831 us |
| `workspaceRevisionBindingGate` (continue) | 5.065 us | `workspaceRevisionBindingGate` (block) | 4.388 us |
| `workspaceRevisionCheckoutGate` (continue) | 3.286 us | `workspaceRevisionCheckoutGate` (unverified) | 2.466 us |
| `workspaceRevisionRemoteGate` (continue) | 2.732 us | `workspaceRevisionRemoteGate` (changed) | 2.664 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `submitWorkspaceRevision` (accepted, mocked seams) | 54.463 us | 64.076 us | 1.18x |
| `verifyWorkspaceRevision` (valid, mocked seams) | 11.257 us | 25.519 us | 2.27x |

Conversation revision key/delivery eligibility, reviewed-revision validation,
prompt and digest-text composition, session-availability gating, admission
receipt precedence (key conflict vs accepted vs refused vs queue refusal) and
binding/checkout/remote verification gates with exact strings, status codes and
field order now run in `workspace_revision.blood`. TypeScript retains store and
admission reads/writes, `turnDigest` SHA-256, `newTurn` UUID/clock inputs,
`Response` construction, error classes/throw mapping, remote credential/network
I/O and async orchestration. Reused instead of duplicating:
`workspace_revision.blood`'s selection parser and `workspace_patch.blood`
revision rules through it, `workspace_repository.blood`'s receipt parser at
the wrapper boundary, `conversation_admissions.blood` ordered JSON and strict
equality helpers, `control_plane.blood` JS string coercion (and
`slack_forms.blood` number formatting through it) and `abi.blood` JSON/text
helpers. The module adds no top-level wasm initialization.

Verification for this wave: `bun run build:blood` produced 16,157,971 bytes
(sha256 `47ce87a6f5f661a6a8f1313d8e796f5f0c9aa6208f6dc9c4a3a84cd50422d595`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,260 tests (6 new); targeted `bunx vitest run
test/workspace-revision.test.ts` passed 9 tests / 1 file; `bun test tests`
passed 1,412 tests / 187 files; `bun run typecheck`, `bun run check:quality`,
`bun run check:config` and `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Wave added on 2026-12-25 (harness-feedback intake decisions)

A 158-scenario differential run compared the archived `git archive HEAD`
`src/conversation/harness-feedback-intake.ts` (imports rewritten to this
checkout's modules) with the Blood-backed wrapper in the same Bun process using
identical mocked Durable Object storage/transactions, fixed clocks, and mocked
GitHub responses. Response status, headers, exact body text, storage get/put/
delete order and arguments, snapshots and fetch calls matched exactly (0 diffs)
across availability and method precedence, invalid/valid report bodies
(including CRLF/title/description normalization, Unicode and limit edges),
thirteen prior-state variants (filed with/missing/null issue, filing, truthy
non-objects and JS-falsy values), quota day mismatch/reset/midnight/next-day/
leap-day and count 0–11, fractional, negative, string, boolean, array and object
threshold edges, created/rejected/unknown GitHub statuses (including malformed
201 bodies, URL mismatch, labeled/unlabeled and thrown fetch), and four
multi-step create/replay/reject/unknown and daily-limit/next-day flows. Two
additional malformed stored-quota cases (matching day, missing count) were
excluded: the original persisted `NaN` while the JSON ABI carries `null`; this
module never writes that state.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `harnessFeedbackIntakeAvailabilityGate` (valid) | 1.012 us | `harnessFeedbackIntakeAvailabilityGate` (invalid) | 2.256 us |
| `harnessFeedbackIntakeMethodGate` (POST) | 0.822 us | `harnessFeedbackIntakeMethodGate` (reject) | 1.676 us |
| `harnessFeedbackIntakeStorageKey` | 1.182 us | `harnessFeedbackIntakePriorClaim` (continue) | 0.987 us |
| `harnessFeedbackIntakePriorClaim` (filed) | 4.942 us | `harnessFeedbackIntakePriorClaim` (unconfirmed) | 2.852 us |
| `harnessFeedbackIntakeQuotaClaim` (new) | 3.338 us | `harnessFeedbackIntakeQuotaClaim` (daily-limit) | 3.086 us |
| `harnessFeedbackIntakeWritePlan` (store) | 6.179 us | `harnessFeedbackIntakeWritePlan` (delete) | 3.073 us |
| `harnessFeedbackIntakeWritePlan` (reply) | 3.068 us | | |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `receiveHarnessFeedback` (created, mocked seams) | 56.525 us | 75.453 us | 1.33x |
| `receiveHarnessFeedback` (filed replay, mocked seams) | 36.121 us | 48.480 us | 1.34x |
| `receiveHarnessFeedback` (daily limit, mocked seams) | 34.508 us | 47.187 us | 1.37x |

Harness-feedback availability/method/invalid-report gates, storage key
composition, prior-state replay/unconfirmed precedence, UTC-day quota selection
with exact threshold and ordered quota+filing put, daily-limit/declined response
plans and created/rejected/unknown write-outcome plans now run in
`harness_feedback_intake.blood`. TypeScript retains env/config reads, bounded
body reading, WebCrypto SHA-256 fingerprinting, the clock and `Date.toISOString`
day serialization, Durable Object storage transactions/reads/writes, GitHub
issue I/O, `Response` construction and async orchestration. Reused instead of
duplicating: `conversation_admissions.blood` JSON/ordered-object helpers,
`control_plane.blood` JS string coercion/number values, `slack_forms.blood` JS
number parsing/formatting and `abi.blood` JSON helpers. The module adds no
top-level wasm initialization. The wrapper cost is dominated by the existing
fingerprint digest and Durable Object transaction; the additional fixed wasm
crossings are ~12–19 us in the mocked wrapper benchmark and negligible against
GitHub network I/O.

Verification for this wave: `bun run build:blood` produced 16,246,495 bytes
(sha256 `4c6053af0abf58569049c13cb14d9e08b437a0331c74022b94daeb2f58f2917d`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,274 tests (5 new); targeted `bunx vitest run
test/harness-feedback.test.ts` passed 6 tests / 1 file; `bun test tests`
passed 1,418 tests / 188 files; `bun run typecheck`, `bun run check:quality`,
`bun run check:config` and `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Startup and footprint

- `blood/backend/aboiteau_backend.wasm`: 19,673,827 bytes raw, 5,265,618 bytes gzip (`gzip -n -c`).
- SHA-256: `233aa654496b05713663366d8f101f611ee6fc99726444f16afb8e8238ca8070`.
- Fresh Bun process import and instantiation of `src/blood/backend.ts`:
  165.2 ms median over seven runs (164.1–198.2 ms).
  This measures the module import inside Bun, excluding process launch.
- Workers and the Vite worker test pool import the wasm as a precompiled
  `WebAssembly.Module`; Bun and the browser bundle fetch the bytes. Browser pages
  that execute a ported module fetch the wasm asset from `/assets/`.

What this means in absolute terms: the scalar decisions are sub-microsecond;
JSON-array helpers are the measurable cost, linear in message count. At a 2 s
poll cadence, a 40-message conversation spends about 0.05 ms per poll on the
batched Blood observation (well under 0.01% of one core), and a 500-message
conversation about 0.75 ms per poll. The remaining gap to TypeScript is the
cost of scanning JSON inside Blood on every call.

### Wave added on 2026-12-25 (lease-renewal step plan decisions)

A 635-scenario differential run compared the archived `git archive HEAD`
`src/conversation/lease-renewal.ts` with the Blood-backed wrapper in the same
Bun process through mocked `LeaseRenewalPorts` and a property-access Proxy.
The matrix covered status results (undefined, null, false, true, 0, empty
string, object), reasons (undefined/null, adopt, renew, empty, wrong case),
native enabled/disabled, container running true/false/undefined, optional
`beforeRenew` as function/undefined/null, and throwing port operations. Port
property reads, `status`/`nativeEnabled`/effect method order, return values and
error messages matched exactly (0 diffs).

Direct Blood plan calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm |
| --- | ---: |
| `conversationLeaseRenewalPlan` (present, maintain) | 1.343 us |
| `conversationLeaseRenewalPlan` (present, release) | 0.816 us |
| `conversationLeaseRenewalPlan` (absent, idle) | 0.715 us |
| `conversationLeaseRenewalPlan` (adopt) | 1.566 us |

Same-process wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `renewConversationLease` (present maintain, close hook) | 0.143 us | 2.882 us | 20.2x |

One-step renewal branch selection (absent adoption gate, present stopped
release, maintain ordering) and lazy port-query descriptors now run in
`lease_renewal.blood`. TypeScript retains the `status()` read, `nativeEnabled()`
call, container-running read, optional close-hook and effect execution, promise
sequencing and orchestration. Reused instead of duplicating: `abi.blood`
`read_json`/`write_text`/JSON helpers, and the existing `conversation_lease.blood`
durable intent transitions and `lease_state.blood` record validation (presence
alone selects this wrapper's path). No top-level wasm initialization was added.
The wrapper uses a small step dispatcher and reduce chain to keep lint-ratchet
complexity and await-in-loop identities at zero new debt.

Verification for this wave: `bun run build:blood` produced 16,089,399 bytes
(sha256 `a99c45ead81bef02d3870af6fd8ce32f56fb305c49a487227c11ec17a480dd3b`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,257 tests (3 new); targeted `bun test
tests/lease-renewal.test.ts` passed 4 tests; `bun test tests` passed 1,412
tests / 187 files; `bun run typecheck`, `bun run check:quality` (tenancy 477
files / 18 allowlisted / 0 violations; lint ratchet 741 existing identities, no
new debt; strict types 165 existing diagnostics, no new debt; DRY 43/355 at 40
and 29/262 at 50; telemetry; file size 4 existing no growth) and `bun run
check:config` exited 0; `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Wave added on 2026-12-25 (project setup profile and dependency graph decisions)

A differential run compared the archived `git archive HEAD`
`src/workspace-project-setup.ts` with the Blood-backed wrapper in the same Bun
process. The first matrix covered profile shapes (repository URLs, registry
forms, OID/digest/checker/cache edges, undefined and non-finite properties),
text byte/BOM/surrogate edges, JSONC comments/trailing commas/duplicate keys
and fixture platform variants. A second 706-case matrix covered manifest and
lockfile containers, forbidden keys, dependency maps and specs, trusted
dependency sorting/mismatch, package tuples/versions/tarballs/integrity,
metadata/bin/optionalPeers/install-script validation, platform compatibility
and optional-branch pruning, graph edges/cycles, and 500 randomized profile
mutations; result status, error name/message, result key order and package
lists matched exactly (0 diffs).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `parseWorkspaceProjectSetupProfile` (valid) | 9.275 us | `parseWorkspaceProjectSetupProfile` (invalid) | 4.504 us |
| `workspaceProjectSetupInputs` (valid) | 34.567 us | `workspaceProjectSetupInputs` (invalid digest) | 14.529 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `parseWorkspaceProjectSetupProfile` (valid) | 0.630 us | 9.179 us | 14.57x |
| `workspaceProjectSetupInputs` (valid) | 17.166 us | 53.670 us | 3.13x |
| `workspaceProjectSetupInputsForRegistry` (valid) | 13.379 us | 40.592 us | 3.03x |

Profile validation/projection, manifest/lockfile byte and digest gates,
dependency/package metadata validation, compatibility filtering, reachability
and package ordering now run in `workspace_project_setup.blood`.
`workspace_project_setup_report.blood` exposes its existing profile parser,
canonical projection and registry validator as public wrappers instead of
duplicating those rules. TypeScript retains `Bun.JSONC.parse` decoding,
`TextEncoder`/`TextDecoder` round-trip preparation, SHA-256 hashing, thrown
error mapping and orchestration. Package ordering matches JavaScript
`localeCompare` for the restricted package-name/exact-version character set
(ICU root/en-US collation, verified across 20,000 random string pairs).

Verification for this wave: `bun run build:blood` produced 16,407,805 bytes
(sha256 `e6ac6ec466ff2c0d2ab893496e54176a4feabef29e2fc3c83eeef170d6651ebf`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,289 tests (7 new in
`workspace_project_setup_tests.blood`); targeted `bun test` for
`workspace-project-setup-profile`, `workspace-project-setup-work`,
`workspace-project-setup-host`, `workspace-project-setup-guest` and
`qualify-ratchet-setup` passed 21 tests / 5 files; `bun test tests` passed
1,418 tests / 188 files; `bun run typecheck`, `bun run check:quality`
(tenancy 489 files / 18 allowlisted / 0 violations; lint ratchet 741 existing
identities, no new debt; strict types 165 existing diagnostics, no new debt;
DRY 43/355 at 40 and 29/262 at 50; telemetry; file size 4 existing no growth)
and `bun run check:config` exited 0; `bun run build:ui && bun run
check:client-bundle` exited 0; `bun run test:workers` was left to parent
integration.

### Wave added on 2026-12-25 (GitHub review-source validation and projection decisions)

A 3,553-scenario differential run compared the archived `git archive HEAD`
`src/github-review-source.ts` with the Blood-backed wrapper in the same Bun
process using mocked fetchers and fresh `Response` bodies. Request URL, method,
redirect, accept/API-version/user-agent/authorization headers, AbortSignal
presence, fetch call counts and outcome (JSON-stringified result property order
or `GitHubReviewSourceError` name/message) matched exactly (0 diffs) across
repository identity inputs and response schemas, snapshot input and payload
matrices (extra fields, case-preserved names, Unicode Kelvin lowercase,
codepoint vs UTF-16 length boundaries, labels/reviewers/teams ordering and
duplicates), diff inputs (40/64-char SHAs and RegExp.test coercion), all file
statuses, hunk header/patch edge cases (CRLF, missing newline markers, partial
hunks, trailing newlines, multiple hunks), numeric safe-integer boundaries, the
300-file cap, 128 KiB JSON.stringify byte cap including near-boundary padding,
redirect/location/status/oversized-body/network failures and malformed wrapper
shapes. Lone UTF-16 surrogates in response strings were excluded from the exact
matrix: the shared UTF-8 wasm ABI normalizes them to U+FFFD, as in other Blood
modules.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `githubReviewSourceConstants` | 2.731 us | `githubReviewSourceValidRepository` | 0.503 us |
| `githubReviewSourceValidRepository` (invalid) | 0.429 us | `githubReviewSourceValidSnapshotInput` | 0.942 us |
| `githubReviewSourceRequestPlan` (repository) | 3.618 us | `githubReviewSourceRequestPlan` (snapshot) | 3.924 us |
| `githubReviewSourceRequestPlan` (diff) | 4.553 us | `githubReviewSourceResponseGate` | 0.512 us |
| `githubReviewSourceHunkRange` | 1.069 us | `githubReviewSourceValidatePatch` | 1.400 us |
| `githubReviewSourceParseRepository` | 2.152 us | `githubReviewSourceParseSnapshot` | 11.579 us |
| `githubReviewSourceParseComparison` | 13.799 us | `githubReviewSourceParseComparison` (invalid) | 7.066 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds,
mocked fetcher returning a fresh 200 JSON `Response`):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `readGitHubReviewRepository` (valid, mocked fetch) | 36.702 us | 45.657 us | 1.24x |
| `readGitHubReviewSnapshot` (valid, mocked fetch) | 42.181 us | 58.311 us | 1.38x |
| `readGitHubReviewDiff` (valid, mocked fetch) | 42.423 us | 58.779 us | 1.39x |
| `readGitHubReviewRepository` (invalid before fetch) | 0.645 us | 2.061 us | 3.19x |

Canonical owner/repository name validation, SHA and positive/nonnegative
safe-integer checks, snapshot/repository/comparison schema and identity
validation, hunk header parsing, patch hunk completeness/count validation, JS
`JSON.stringify` byte-size accounting, request URL/header plans, response gate
and ordered result projections now run in `github_review_source.blood`.
TypeScript retains HTTP fetches, `Headers`/`AbortSignal` construction, bounded
JSON response reading, `GitHubReviewSourceError` construction/throw mapping and
async orchestration. Reused instead of duplicating: `abi.blood` JSON/UTF
helpers, `conversation_admissions.blood` ordered JSON helpers,
`workspace_repository.blood`'s 40/64 lowercase hex commit predicate,
`slack_forms.blood`'s JS number formatting and
`provider_catalog_cache.blood`'s canonical JSON integer numbers. The module
adds no top-level wasm initialization. `src/github-review-source.ts` reuses the
API JSON interfaces to keep the DRY baseline unchanged.

Verification for this wave: `bun run build:blood` produced 16,688,476 bytes
(sha256 `70d134661dbeba4bc390819616ae4397a763ffc5874541849645391db1a03c10`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,317 tests (7 new in
`github_review_source_tests.blood`); targeted `bun test
tests/github-review-source.test.ts tests/github-workflow-runs.test.ts` passed
19 tests / 2 files; `bun test tests` passed 1,426 tests / 189 files;
`bun run typecheck`, `bun run check:quality` (tenancy 497 files / 18 allowlisted
/ 0 violations; lint ratchet 741 existing identities, no new debt; strict types
165 existing diagnostics, no new debt; DRY 43/355 at 40 and 29/262 at 50;
telemetry; file size 4 existing no growth) and `bun run check:config` exited 0;
`bun run build:ui && bun run check:client-bundle` exited 0; `bun run
test:workers` was left to parent integration.

### Wave added on 2026-12-25 (GitHub review webhook ingress decisions)

A 2,542-check differential run compared the archived `git archive HEAD`
`src/github-review-webhook.ts` with the Blood-backed wrapper in the same Bun
process using fresh requests and mocked `forward` seams. Path construction and
secret derivation (valid/invalid keys, UUID versions/variants/case/sentinels,
master UTF-8 byte boundaries including multi-byte text, error class name/message
and exact secret message bytes), route/header/method/master/content-type/
signature precedence, signature byte tampering and body-size boundaries,
event/delivery normalization across event names, delivery IDs, payload action/
repository/reviewer/SHA/state/label variants, raw JSON decode/UTF-8/BOM/
duplicate-key/lone-surrogate-escape/huge-exponent cases, forward status/throw
mapping, forwarded call counts, response bodies and JSON-stringified forwarded
delivery property order matched exactly (0 diffs).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `githubReviewWebhookConstants` | 0.776 us | `githubReviewWebhookPath` (valid) | 2.327 us |
| `githubReviewWebhookPath` (invalid) | 1.076 us | `githubReviewWebhookSecretPlan` (valid) | 1.751 us |
| `githubReviewWebhookSecretPlan` (invalid) | 1.278 us | `githubReviewWebhookRoute` (valid) | 2.888 us |
| `githubReviewWebhookRoute` (invalid) | 0.736 us | `githubReviewWebhookSignatureValid` (valid) | 0.755 us |
| `githubReviewWebhookSignatureValid` (invalid) | 0.572 us | `githubReviewWebhookContentTypeValid` (valid) | 0.746 us |
| `githubReviewWebhookContentTypeValid` (invalid) | 0.617 us | `githubReviewWebhookRequestPlan` (ok) | 4.053 us |
| `githubReviewWebhookRequestPlan` (405) | 1.642 us | `githubReviewWebhookDeliveryPlan` (delivery) | 16.041 us |
| `githubReviewWebhookDeliveryPlan` (204) | 1.897 us | `githubReviewWebhookForwardStatus` | 0.616 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7
rounds, mocked `forward` returning a fresh 202 `Response`):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `githubReviewWebhookPath` (valid) | 0.225 us | 2.357 us | 10.46x |
| `githubReviewWebhookPath` (invalid) | 0.244 us | 1.434 us | 5.87x |
| `deriveGitHubReviewWebhookSecret` (valid, HMAC) | 13.876 us | 16.549 us | 1.19x |
| `deriveGitHubReviewWebhookSecret` (invalid) | 0.544 us | 2.077 us | 3.82x |
| `handleGitHubReviewWebhook` (signed ping 204) | 68.416 us | 81.199 us | 1.19x |
| `handleGitHubReviewWebhook` (forward 202) | 83.285 us | 108.638 us | 1.30x |
| `handleGitHubReviewWebhook` (auth 401) | 2.906 us | 5.299 us | 1.82x |

Webhook path validation/encoding, secret-plan validation and NUL-delimited
message composition, canonical route identity decoding, header signature/
content-type gates, request-gate precedence, delivery normalization/event
projection and forward status mapping now run in `github_review_webhook.blood`.
TypeScript retains Request/Response, bounded body reading, TextDecoder/JSON.parse,
WebCrypto HMAC derivation and signature verification, TypeError mapping and async
orchestration. Reused instead of duplicating: `abi.blood` JSON/UTF-16/JS-trim
helpers, `conversation_admissions.blood` ordered-object helpers,
`conversation_key.blood` `safe_decode_text`, `work_turn_link.blood`
`is_conversation_key`, `publication_contract.blood` `is_publication_uuid`
(ASCII-lowercased for the case-insensitive pattern), `workspace_profile.blood`
`encode_uri_component` and `github_review_trigger.blood` `parse_review_event`.

Verification for this wave: `bun run build:blood` produced 17,220,447 bytes
(sha256 `838f4461e65536471d687be933ba8a33b864421669fc0f6fb74755d3e3c62526`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,349 tests (5 new in
`github_review_webhook_tests.blood`); targeted `bun test` for the six GitHub
review/webhook suites passed 48 tests / 6 files; `bun test tests` passed 1,426
tests / 189 files; `bun run typecheck`, `bun run check:quality` (tenancy 505
files / 17 allowlisted legacy sites / 0 violations; lint ratchet 741 existing
identities, no new debt; strict types 165 existing diagnostics, no new debt; DRY
43/355 at 40 and 29/262 at 50; telemetry; file size 4 existing no growth) and
`bun run check:config` exited 0; `bun run build:ui && bun run
check:client-bundle` exited 0; `bun run test:workers` was left to parent
integration.

### Wave added on 2026-12-25 (alert source-aggregation decisions)

A 40-scenario differential run compared the archived `git archive HEAD`
`src/alert-aggregation.ts` (imports rewritten to this checkout's modules) with
the Blood-backed wrapper in the same Bun process using mocked Settings handles,
list/agent seams and fixed JSON payloads. Returned AlertSources metrics/spend/
budget totals, source/failure/residual arrays, error names/messages from
`AlertSourceLimitError`, concurrency peaks, constants and rejection outcomes
matched exactly (0 diffs) across strict sums/duplicates/rejected rows,
missing/null/primitive payloads, negative/non-number metrics and amounts, error
precedence, null payload property-access TypeErrors, non-OK/invalid-JSON/fetch
failures, list failures, 100/101-agent cap boundary, concurrency 0/negative/
fractional/2 clamping, legacy defaults/raw negatives/invalid-JSON catches/non-OK
parses/property-access throws and class message counts. The differential found
one exactness issue, fixed before the final run: Blood-requested payload
property-access throw targets had to evaluate the original expressions
(`metrics.metrics`, `usage.costUSD`, `settings.dailyBudgetUSD`,
`metricsBody.metrics`, etc.) to preserve the engine TypeError message.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `alertSourceValues` (valid) | 4.506 us | `alertSourceValues` (invalid) | 2.282 us |
| `alertSourceAggregate` (2 reads) | 10.100 us | `alertSourceLimit` (101) | 0.894 us |
| `alertSourceConcurrency` (2.9) | 0.730 us | `alertSourceLegacySources` (global) | 6.031 us |

Source caps, concurrency clamping, fan-out limit/response error texts, metrics
and amount validation with precedence, legacy projection/fallback, strict read
aggregation/order/residual and all nullish/error decisions now run in
`alert_aggregation.blood`. TypeScript retains Settings DO fetch/json I/O,
catch fallbacks, bounded async fan-out scheduling, tenancy enumeration,
`AlertSourceLimitError`/Error construction and throw mapping, and orchestration.
Reused instead of duplicating: `alerts.blood` `format_number`, `abi.blood`
JSON/UTF helpers and `conversation_admissions.blood` ordered-object helpers.
The module adds no top-level wasm initialization.

Verification for this wave: `bun run build:blood` produced 17,267,229 bytes
(sha256 `1f755947492aa71cc52500297bedea7b9fcd7718bfbe1aadf21ff06e2ca1821c`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,357 tests (8 new in
`alert_aggregation_tests.blood`); targeted `bun test
tests/alerts.test.ts tests/blood-backend.test.ts` passed 16 tests / 2 files;
targeted worker suites `test/alert-aggregation.test.ts` and
`test/scheduled-alerts.test.ts` passed 18 tests / 2 files; `bun test tests`
passed 1,426 tests / 189 files; `bun run typecheck`, `bun run check:quality`
(tenancy 507 files / 17 allowlisted legacy sites / 0 violations; lint ratchet
741 existing identities, no new debt; strict types 165 existing diagnostics, no
new debt; DRY 43/355 at 40 tokens and 29/262 at 50 tokens; telemetry; file size
4 existing no growth) and `bun run check:config` exited 0; `bun run build:ui &&
bun run check:client-bundle` exited 0 (`7 assets`); `bun run test:workers` was
left to parent integration.

### Wave added on 2026-12-25 (GitHub review preview decisions)

A 77-scenario differential run compared the archived `git archive HEAD`
`src/github-review-preview.ts` (imports rewritten to this checkout's modules)
with the Blood-backed wrapper in the same Bun process using mocked binding and
token callbacks, global fetch snapshot fixtures, and fresh request bodies.
Status, response text, allow/cache-control/content-type headers, call order
(binding/token/fetch), thrown error names/messages, method-gate/body-size/UTF-8/
JSON edge cases, strict-schema field/reviewer/pull/branch/label limits
(including Unicode code point and trim boundaries), binding/repository URL
normalization (query, fragment, backslash, dot and percent-encoded dot
segments), repository-change precedence, reviewer-request selection, trigger
match reasons/missing-label order and 503/409/405/400/200 replies matched
exactly (0 diffs). The differential found two exactness issues, both fixed
before the final run: Zod v4 string min/max checks count Unicode code points
rather than UTF-16 code units for base-branch and label bounds, and missing or
null binding IDs compare equal on both binding reads rather than refusing the
result plan. JS falsy bindings map to the missing-binding 409 before repository
validation.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `githubReviewPreviewConstants` | 2.510 us | `githubReviewPreviewMethodGate` (proceed) | 0.743 us |
| `githubReviewPreviewMethodGate` (405) | 1.856 us | `githubReviewPreviewInputPlan` (valid) | 4.225 us |
| `githubReviewPreviewInputPlan` (invalid) | 2.349 us | `githubReviewPreviewBindingPlan` (valid) | 2.090 us |
| `githubReviewPreviewBindingPlan` (missing) | 2.260 us | `githubReviewPreviewResultPlan` (matched) | 6.637 us |
| `githubReviewPreviewResultPlan` (missing labels) | 6.365 us | `githubReviewPreviewSourceErrorReply` | 1.609 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7
rounds, mocked fetch returning a fresh 200 JSON snapshot):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `githubReviewPreview` (405) | 0.779 us | 2.943 us | 3.78x |
| `githubReviewPreview` (400) | 6.495 us | 10.426 us | 1.61x |
| `githubReviewPreview` (409) | 7.791 us | 14.862 us | 1.91x |
| `githubReviewPreview` (200) | 87.234 us | 96.286 us | 1.10x |

Method/input/binding/repository/identity validation, strict-schema normalization
with trimmed labels, binding truthiness and URL pathname/dot-segment extraction,
reviewer-request selection, trigger match/reason projection, binding-change
precedence, response body field order and exact reply/error plans now run in
`github_review_preview.blood`. TypeScript retains bounded body reading,
UTF-8 decoding/JSON.parse, binding/token callbacks, snapshot GitHub network I/O,
Response construction and async orchestration. Reused instead of duplicating:
`abi.blood` JSON/UTF/JS-trim/truthiness helpers, `conversation_admissions.blood`
ordered-object helpers, `agent_policy.blood` Cc control detection,
`agent_tools.blood` `new URL(url).pathname.slice(1)` extraction,
`github_review_report.blood` reviewer-request selection and
`github_review_trigger.blood` `match_review_state`. The module adds no top-level
wasm initialization.

Verification for this wave: `bun run build:blood` produced 17,516,496 bytes
(sha256 `944bb4c9eda8f2af6fa8e1d586548d3e90ad173b998779725b7b4e607d27a5c6`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,392 tests (5 new in
`github_review_preview_tests.blood`); targeted `bun test` for the eight GitHub
review/automation suites passed 70 tests / 8 files; targeted worker suite
`bunx vitest run test/github-review-preview.test.ts` passed 3 tests;
`bun test tests` passed 1,426 tests / 189 files; `bun run typecheck`,
`bun run check:quality` (tenancy 515 files / 17 allowlisted legacy sites / 0
violations; lint ratchet 1,322 files / 741 existing identities, no new debt;
strict types 165 existing diagnostics, no new debt; DRY 43/355 at 40 tokens and
29/262 at 50 tokens; telemetry; file size 4 existing no growth) and
`bun run check:config` exited 0; `bun run build:ui && bun run
check:client-bundle` exited 0 (`7 assets`); `bun run test:workers` was left to
parent integration.
