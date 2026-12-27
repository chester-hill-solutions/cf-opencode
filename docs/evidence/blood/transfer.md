# Session host, transfers, teams and access

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](events.md) · [Next](automation.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 4869–5446.
Results and references to “current” apply to the revisions described below.

- [session-host decisions](#wave-added-on-2026-12-25-session-host-decisions)
- [OpenCode device credential policy](#wave-added-on-2026-12-25-opencode-device-credential-policy)
- [recycle-route decisions](#wave-added-on-2026-12-25-recycle-route-decisions)
- [work-run transfer store decisions](#wave-added-on-2026-12-25-work-run-transfer-store-decisions)
- [workspace team-store decisions](#wave-added-on-2026-12-25-workspace-team-store-decisions)
- [work-run transfer route decisions](#wave-added-on-2026-12-25-work-run-transfer-route-decisions)
- [workspace-access ingress decisions](#wave-added-on-2026-12-25-workspace-access-ingress-decisions)
- [GitHub workflow-run validation and projection decisions](#wave-added-on-2026-12-25-github-workflow-run-validation-and-projection-decisions)
- [root workspace-access catalog and status decisions](#wave-added-on-2026-12-25-root-workspace-access-catalog-and-status-decisions)

## Migration notes

### Wave added on 2026-12-25 (session-host decisions)

A 65-check differential run (63 `sessionOperations` scenarios plus 2
`repositoryImportPreparation` invocation paths) compared the archived
`git archive HEAD` `src/conversation/session-host.ts` (imports rewritten to
this checkout's modules) with the Blood-backed wrapper in the same Bun process
using mocked native/embedded harnesses, `checkInternet`, metadata/prompt/config
and server-info seams with ordered effect logs. Returned host keys and method
identities, required effect order (including duplicate internet checks around
repository preparation and policy verification), prompt payload key order,
delivery, message id, default-source versus explicit source values, metadata
call order, error propagation, receipt mismatch text, unreadable-receipt
`TypeError` name/message and repository-preparation outcomes matched exactly
(0 diffs) across native/embedded wiring, explicit/omitted/undefined/null/typed
sources, unicode/empty/missing/non-string operation ids, policy verification
accept/bad-version/bad-policy/server-info-failure paths, repository getter
presence/throw timing, check/harness/prompt/metadata/submit failures, receipt
session/operation/both mismatches, missing/extra/primitive/null/undefined
receipts and both preparation paths.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `sessionHostPlan` (native) | 0.895 us | `sessionHostPlan` (embedded) | 1.172 us |
| `sessionHostNativeSubmit` (default source) | 0.863 us | `sessionHostNativeSubmit` (slack) | 0.925 us |
| `sessionHostReceipt` (match) | 1.285 us | `sessionHostReceipt` (mismatch) | 1.320 us |
| `sessionHostReceipt` (type_error) | 0.833 us | | |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| two host setups | 0.163 us | 2.338 us | 14.3x |
| native submit (mocked) | 0.181 us | 1.257 us | 6.95x |
| embedded submit (mocked) | 0.157 us | 1.539 us | 9.77x |
| embedded prepare (valid policy) | 5.240 us | 6.495 us | 1.24x |
| embedded use (mocked) | 0.187 us | 0.175 us | 0.94x |

Embedded/native host selection, availability and wiring descriptors, ordered
prepare/use/submit effect plans (including the lazy optional repository
preparation step), native prompt delivery/message-id/default-source/field-order
projection and receipt session/operation strict-match acknowledgement with the
exact mismatch error now run in `session_host.blood`. TypeScript retains the
OpenCode harness/client calls, accounting-policy verification, repository-import
closure delegation, error classes/throw mapping (including realizing the native
`TypeError` for a null/undefined receipt) and async orchestration. Reused
instead of duplicating: `conversation_admissions.blood` JSON/option and
strict-equality helpers (`ca_opt_field`, `ca_strict_option_eq`) and
`control_plane.blood` `ctrlp_js_string` for template-literal message-id
coercion. The module adds no top-level wasm initialization.

Verification for this wave: `bun run build:blood` produced 15,878,960 bytes
(sha256 `2cedeb9b07cddf2e8a43b0ec50aeb4e4a111b83f7537c6526c4b382f365ce82b`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,243 tests (3 new); targeted
`bunx vitest run test/workspace-repository.test.ts
test/session-recovery.test.ts test/session-unreplayable.test.ts
test/native-check-grants.test.ts tests/session-owner.test.ts` passed 35 tests /
4 files; `bun test tests` passed 1,412 tests / 187 files; `bun run typecheck`,
`bun run check:quality`, `bun run check:config` and `bun run
build:ui && bun run check:client-bundle` exited 0; `bun run test:workers` was
left to parent integration.

### Wave added on 2026-12-25 (OpenCode device credential policy)

A 67-scenario differential run compared the archived `git archive HEAD`
`src/conversation/opencode-device.ts` with the Blood-backed wrapper in the same
Bun process under mocked store/post seams and a fixed `Date.now`: 43 renewal
timelines (unchanged/eligibility boundaries, credential selection/shadowing,
unrecognized account, request success, response failure, token validation and
organization-change precedence) and 24 `isDeviceCredential` inputs matched
exactly (0 diffs), including request URL/headers/body, response reading bounds,
store save/load state, credential field order, error messages and the original
`&&` falsy results (`""`, `null`, `undefined`, `0`, `false`).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `opencodeDeviceCredentialResult` (valid) | 3.678 us | `opencodeDeviceIsCredential` (flag, valid) | 3.390 us |
| `opencodeDeviceRenewPlan` (renew) | 7.786 us | `opencodeDeviceResponseGate` (ok) | 0.623 us |
| `opencodeDeviceToken` (valid) | 1.578 us | `opencodeDeviceApply` (matching org) | 7.375 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `isDeviceCredential` (valid) | 0.015 us | 3.728 us | 249x |
| `renewDevice` unchanged path (awaited) | 0.142 us | 6.360 us | 44.8x |
| `renewDevice` refresh success path (awaited) | 6.510 us | 27.011 us | 4.15x |

Device credential recognition, renewal eligibility and request/body plans,
response-ok and token validation gates, organization-change equality, expiry
computation and merged credential field order now run in
`opencode_device.blood`. TypeScript retains the store reads/writes,
network/serialized-queue I/O, `readBoundedJsonResponse`, `AbortSignal.timeout`,
clocks (`Date.now`), error throwing and async orchestration. Reused instead of
duplicating: `agent_providers.blood` `AP_CONSOLE_SERVER`/`ap_str_eq_field`,
`conversation_admissions.blood` ordered-object/strict-equality/undefined
helpers, `provider_catalog_cache.blood` integer-or-float number formatting,
`slack_forms.blood` `js_number` and `abi.blood` JSON/UTF-8 helpers. The module
adds no top-level wasm initialization.

Verification for this wave: `bun run build:blood` produced 16,152,832 bytes
(sha256 `4e97ef491eab0ca7e539c385b68d8076a00855de901a2819de3457c8d3dabe32`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,259 tests (6 new); targeted `bunx vitest run
test/agent-provider-store.test.ts` passed 3 tests; `bun test tests` passed
1,412 tests / 187 files; `bun run typecheck`, `bun run check:quality`,
`bun run check:config` and `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Wave added on 2026-12-25 (recycle-route decisions)

An 82-scenario differential run compared the archived `git archive HEAD`
`src/conversation/recycle-route.ts` with the Blood-backed wrapper in the same
Bun process using mocked callbacks, lock/usage wrappers and ordered call logs.
Response status, statusText, headers, exact body text, blocked-response identity
and pass-through, callback order, restart call count, synchronous versus
rejected outcomes and error names/messages matched exactly (0 diffs) across
truthy/falsy/non-boolean returns at every gate and effect, blocked response/
falsy/plain-object returns, restart absent/undefined/null/function/throw/promise/
non-function, all failure precedence combinations, callback throws, and wrapper
sync-throw/reject/sync-return paths.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `recycleRoutePlan` (no restart) | 4.733 us | `recycleRoutePlan` (restart) | 5.133 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `recycleRoute` (success, mocked seams) | 0.473 us | 6.165 us | 13.03x |
| `recycleRoute` (success + restart, mocked seams) | 0.458 us | 6.648 us | 14.51x |

The locked/usage-lifecycle step plan, gate and effect ordering, outcome
precedence, failure strings, status codes, JSON body field order (including
`ok` before `error` for 503 refusals and error-only 409 conflicts), success
body and optional sync restart placement now run in `recycle_route.blood`.
TypeScript retains every callback into the Durable Object collaborators
(`withLock`, `withUsageLifecycle`, upgrades, blocked lifecycle, stream drain,
checkpoint capture, container stop, lease release, snapshot clear and restart
abort), `Response` construction and async error propagation. Reused instead of
duplicating: `conversation_admissions.blood` ordered JSON-object helpers
(`ca_empty_object`/`ca_set`) and `abi.blood` JSON decode/write helpers. The
module adds no top-level wasm initialization. A wrapper call crosses wasm once
to fetch the plan and then executes descriptors in order; the fixed JSON/wasm
crossing cost accounts for the ~6 us wrapper time, negligible against the
locked lifecycle, checkpoint and container stop I/O the route gates. Added
`tests/recycle-route.test.ts` (8 wrapper scenarios) and
`blood/backend/recycle_route_tests.blood` (3 Blood regression tests).

Verification for this wave: `bun run build:blood` produced 16,213,799 bytes
(sha256 `6583b256db27e66add697326acbc55ecd61f7da4793c1fbcb8f0c85a4d3bf01a`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,272 tests (3 new); targeted `bunx vitest run
test/recycle-image.test.ts` passed 5 tests / 1 file; `bun test tests` passed
1,426 tests / 189 files; `bun run typecheck`, `bun run check:quality`,
`bun run check:config` and `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Wave added on 2026-12-25 (work-run transfer store decisions)

A 46-scenario differential run (1,019 store calls per implementation,
including a 972-combination relaxed-schema recipient-offer matrix) compared the
archived `git archive HEAD` `src/work-run-transfer-store.ts` with the
Blood-backed wrapper in the same Bun process through an in-memory
`bun:sqlite` D1 shim and fixed `Date.now`. It covered offer row projection
(null/missing/unicode/claimed), insert fresh and replay with null/empty/maximum
ASCII and 2-byte UTF-8 replies, oversize rejection before cleanup, the bounded
100-row expired-payload cleanup, insert-not-retained failure, listClaimed
ordering/ties/limit/ownership, recipient live/expired strict boundary/digest/
owned branches plus relaxed rows, and claim success/failure snapshot, expiry,
recipient digest, verified-account, tenant-owner, agent-tenant, email
normalization, retry and relaxed claimed-at-null cases. Results, thrown error
messages and full `work_run_transfers` table dumps matched exactly (0 diffs).

Direct Blood call timings (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call; 1000 iterations for the 64 KiB reply
gate):

| Operation | Blood via wasm |
| --- | ---: |
| `workRunTransferStoreConstants` | 0.655 us |
| `workRunTransferStoreRow` | 3.305 us |
| `workRunTransferStoreRecipientOffer` (live) | 3.969 us |
| `workRunTransferStoreRecipientOffer` (claimed) | 3.927 us |
| `workRunTransferStoreNormalizeEmail` | 0.757 us |
| `workRunTransferStoreReplyGate` (small) | 0.647 us |
| `workRunTransferStoreReplyGate` (64 KiB) | 46.303 us |
| `workRunTransferStoreClaimedRow` | 3.651 us |

Same-process wrapper comparison against the archived store with a stub D1 seam
(warmed, 2000 iterations, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `offerByRequest` | 0.125 us | 3.450 us | 27.5x |
| `recipientOffer` (live) | 0.176 us | 4.322 us | 24.5x |
| `claim` (owned retry) | 0.235 us | 4.669 us | 19.9x |

Column/limit constants, exact error texts, row projection, reply byte gate,
email normalization, recipient eligibility and claimed-owner checks now run in
`work_run_transfer_store.blood`. TypeScript retains D1 prepare/bind/run/first/
all, the SQL atomic claim snapshot guard and EXISTS joins, cleanup clock
(`Date.now`), Error throwing and orchestration. Reused instead of duplicating:
`turn_replies.blood` `TR_TRANSFER_REPLY_LIMIT`, `alerts.blood`
`format_number`, `abi.blood` JSON/UTF/`trim_js` helpers and
`std.text.ascii_lower_str`. The wrapper reads constants once at module load;
no new top-level wasm initialization was added and `runtime.ts` is unchanged.
Moving the recipient-offer filter from SQL to Blood after the primary-key read
and moving the claim-read owner comparison to Blood was verified against the
archived SQL in the differential run.

Verification for this wave: `bun run build:blood` produced 16,347,053 bytes
(sha256 `912472d852d79feacd4fbdcaf190d70a0fb25b521300b557b582e63ce67b9138`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,287 tests (5 new); targeted `bun test
tests/blood-backend.test.ts` passed 8 tests; targeted `bunx vitest run
test/auth-signup.test.ts` passed 23 tests; `bun test tests` passed 1,418
tests / 188 files; `bun run typecheck`, `bun run check:quality` (tenancy 489
files / 18 allowlisted / 0 violations; lint ratchet 1,295 files / 741 existing
identities, no new debt; strict types 165 existing diagnostics, no new debt; DRY
43/355 at 40 and 29/262 at 50; telemetry; file size 4 existing no growth) and
`bun run check:config` exited 0; `bun run build:ui && bun run
check:client-bundle` exited 0; `bun run test:workers` was left to parent
integration.

### Wave added on 2026-12-25 (workspace team-store decisions)

A 175-scenario differential run compared the archived `git archive HEAD`
`src/workspace-team-store.ts` with the Blood-backed wrapper in the same Bun
process using mocked D1/Tenancy statements, Durable Object storage, Settings
hint/slack stubs, deterministic UUIDs and clocks, and ordered effect logs.
Response status/headers/JSON body field order, storage snapshots, workspace
hints and DB/storage/settings/UUID call order matched with 0 behavioral diffs
across 172 exact scenarios and 3 malformed null/undefined internal-body
scenarios that throw the same TypeError type in the same precedence position
(only Bun/JSC call-site message text differs; both call `Object.keys` /
property access and produce the standard V8 TypeError message). Coverage
included names/actions JS coercion, hint fetch success/failure, route prefix
and tenant/name boundaries, hint-index GET/POST/invalid JSON, authority
owner/member/legacy/bootstrap/stamp mismatch, privileged view projection and
expiry/recipient filtering, commit expiry filtering, invite validation/owner/
member/duplicate/100-limit/expiry boundaries, email Unicode normalization and
regex/length cases, cancel/edit/remove gates and invitation cleanup, token
verification gate order with preview/accept/repeat/hint-write-before-commit and
hint failure, manage access/people/mutation/role/revision precedence,
slack-check and slack browser dispatch, and malformed-payload error order.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `workspaceTeamNames` | 0.972 us | `workspaceTeamAction` | 0.828 us |
| `workspaceTeamDelegates` | 0.756 us | `workspaceTeamInactive` | 1.132 us |
| `workspaceTeamAuthority` | 5.390 us | `workspaceTeamView` (admin) | 11.625 us |
| `workspaceTeamInvite` (proceed) | 13.800 us | `workspaceTeamCancel` (proceed) | 8.361 us |
| `workspaceTeamUpdate` (edit) | 7.078 us | `workspaceTeamManage` (people) | 5.791 us |
| `workspaceTeamRoute` | 2.047 us | `workspaceTeamDirectoryGate` | 1.109 us |
| `workspaceTeamDirectoryDispatch` (slack) | 3.249 us | `workspaceTeamIndex` (new) | 2.789 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `workspaceAction` | 0.009 us | 0.841 us | 94.8x |
| `teamStore` people (mocked seams, body consumed) | 11.650 us | 55.560 us | 4.77x |

Workspace team role/delegation rules, exact request bodies, email
normalization (including JavaScript U+0130 expansion and Greek final-sigma
context) and matching, invitation validation/expiry checks, authority
resolution, view/projection ordering, invite/cancel/edit/remove/commit plans,
invitation-token gate ordering, join/preview/hint plans, management action
routing, Durable Object route/name validation, directory gates/dispatch and
hint-index validation/dedupe now run in `workspace_team_store.blood`.
TypeScript retains D1 statements, Durable Object storage and Settings RPC,
opaque token generation/hash/verification, UUID generation, clocks
(`Date.now`), `Response` construction, malformed-body TypeError boundary
mapping and async orchestration. Reused instead of duplicating:
`tenancy.blood` `valid_tenant_id_text`, `control_plane.blood`
`ctrlp_js_string`, `slack_forms.blood` JS number formatting, `abi.blood`
UTF-16/trim/whitespace/JSON helpers and `conversation_admissions.blood`
ordered JSON/object helpers. The module adds no top-level wasm initialization.

Verification for this wave: `bun run build:blood` produced 16,344,916 bytes
(sha256 `3011af1b06d0cd9a2ffc4006f64f444d1e848f8d549ea18617c931c4a5787cad`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,282 tests (13 new); targeted `bunx vitest run
test/auth-foundation.test.ts test/slack-policy.test.ts` passed 31 tests /
2 files; `bun test tests` passed 1,418 tests / 188 files; `bun run
typecheck`, `bun run check:quality`, `bun run check:config` and `bun run
build:ui && bun run check:client-bundle` exited 0; `bun run test:workers` was
left to parent integration.

### Wave added on 2026-12-25 (work-run transfer route decisions)

A 133-scenario differential run compared the archived `git archive HEAD`
`src/work-run-transfer-route.ts` with the Blood-backed wrapper in the same Bun
process using mocked auth/session, personal-access, conversation-source, store
and tenancy seams, deterministic clocks/UUIDs and logged SHA-256 calls.
Returned `undefined` vs response status/headers/body, every mocked call in
order, SHA-256 calls, store arguments (scope/claim/insert), `Date.now` and UUID
effects matched exactly (0 diffs) across path/query/method/configuration/auth
precedence, preview/create body validation, source 404/409/500/throw/invalid
JSON/shape/turn-mismatch/hash-mismatch/valid flows, offer replay/conflict/
source-change/insert receipt/replay/conflict, list rows, recipient offer/result
ownership and snapshot-integrity paths, claim body gate/offer/claim outcomes and
thrown store/auth seams folding into the disabled reply. Two malformed stored
states outside the route contract (undefined `claimedAt`/source fields) were
not included.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `workRunTransferRoutePlan` (authenticate) | 1.354 us | `workRunTransferRoutePlan` (pass) | 1.230 us |
| `workRunTransferRoutePlan` (method 405) | 1.328 us | `workRunTransferRoutePlan` (unavailable 404) | 1.632 us |
| `workRunTransferSourceStatus` (200) | 0.709 us | `workRunTransferSourceVerify` (hash) | 0.875 us |
| `workRunTransferOfferReplay` (match) | 8.746 us | `workRunTransferOfferReplay` (conflict) | 5.350 us |
| `workRunTransferOfferReply` (valid) | 4.238 us | `workRunTransferResultGate` (valid) | 1.357 us |
| `workRunTransferResultReply` (valid) | 4.534 us | `workRunTransferListReply` (2 items) | 3.386 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `workRunTransferRoute` preview source valid (mocked seams) | 30.913 us | 50.903 us | 1.65x |
| `workRunTransferRoute` create insert (mocked seams) | 52.943 us | 80.829 us | 1.53x |
| `workRunTransferRoute` claim valid (mocked seams) | 26.925 us | 50.095 us | 1.86x |
| `workRunTransferRoute` list results (mocked seams) | 3.242 us | 13.192 us | 4.07x |

Route/path segmentation, UUID/query/method/configured precedence, recipient vs
operator auth gating, recipient branch/hash selection (including list
short-circuit), claim body gating, request-validation error selection, source
response status and verification gates, snapshot hash gates, offer match/
replay/insert/receipt projections, owner equality, result/offer reply payload
field order and list wrapping now run in `work_run_transfer_route.blood`.
TypeScript retains Request/Response construction, URL parsing/query presence,
bounded body reads, conversation DO fetches, WebCrypto HMAC recipient hashing
and SHA-256, store/D1 persistence, existing Zod schema validation in
`work-run-transfer.ts` (explicitly out of this wave), clocks
(`Date.now`), random UUIDs, thrown errors and async orchestration. Reused
instead of duplicating: `conversation_admissions.blood` ordered JSON/field
helpers (`ca_field_*`, `ca_opt_field`, `ca_str_json`, `ca_num_json`,
`ca_raw_json`), `slack_forms.blood` JS number formatting through
`ca_num_json`, `control_auth.blood` `constant_time_equal` and
`abi.blood` JSON/UTF-16 helpers. The module adds no top-level wasm
initialization. The wrapper cost is dominated by the mocked async seams and
existing WebCrypto SHA-256/HMAC digests; the additional fixed wasm crossings
are ~10–28 us in the mocked wrapper benchmark and negligible against D1/store
and conversation DO I/O.

Verification for this wave: `bun run build:blood` produced 16,587,215 bytes
(sha256 `29f5c9dd1cc85310a70731b59f1f79e48c1e3646de678f4104f3ad1875d87ef4`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,288 tests (6 new); targeted `bunx vitest run
test/auth-signup.test.ts` passed 23 tests / 1 file; `bun test tests` passed
1,418 tests / 188 files; `bun run typecheck`, `bun run check:quality`,
`bun run check:config` and `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Wave added on 2026-12-25 (workspace-access ingress decisions)

A 220-check differential run compared the archived `git archive HEAD`
`src/workspace-access-ingress.ts` with the Blood-backed wrapper in the same Bun
process, with deterministic crypto nonces and mocked D1/channel resolution,
conversation stubs, Slack fetch and errors. Responses (status, ordered headers,
exact HTML and body text), forwarded fetch URLs/methods/headers/body field
order, Slack private replies and call timelines matched exactly (0 diffs)
across: 18 action-classification payload shapes (arrays/objects/null/primitives);
144 channel-ownership combinations (all five resolution states, D1
bound/invalid/unavailable rows, tenancy present/absent, undefined/null/empty/
strict/legacy/other modes, legacy/namespaced/missing/non-string keys and
team/channel undefined/empty/matched edges); 24 connect-page routes and
submissions, each comparing both response and call timeline (encoded/malformed/
extra/missing paths, http/https protocols, GET/lowercase/HEAD/PUT,
matching/missing/mismatched origins, missing/wrong/case-variant/parameterized
content types, valid/missing/malformed/duplicate/oversized bodies,
200/410/422/500 forward responses and fetch throws); and 10 action-handler
scenarios (undefined payload, missing bot
token, invalid value/actor, legacy success, 403/500 refusals, thrown stub,
namespaced denial and omitted thread).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `workspaceAccessIngressIsAction` | 3.584 us | `workspaceAccessIngressActionPlan` (valid) | 4.824 us |
| `workspaceAccessIngressActionPlan` (reject) | 0.787 us | `workspaceAccessIngressChannelOwns` (resolved) | 1.716 us |
| `workspaceAccessIngressChannelOwns` (unbound) | 0.975 us | `workspaceAccessIngressLinkRefusal` | 0.504 us |
| `workspaceAccessIngressTargetPath` | 0.892 us | `workspaceAccessIngressLinkMessage` | 0.850 us |
| `workspaceAccessIngressPage` (no form) | 3.962 us | `workspaceAccessIngressPage` (form) | 7.794 us |
| `workspaceAccessIngressSubmissionType` | 0.584 us | `workspaceAccessIngressSubmission` (valid, 2048-char key) | 16.369 us |
| `workspaceAccessIngressConnectRoute` (GET) | 1.986 us | `workspaceAccessIngressConnectRoute` (POST) | 1.964 us |
| `workspaceAccessIngressForwardPlan` (410) | 0.736 us | `workspaceAccessIngressSubmitPayload` | 4.554 us |
| `workspaceAccessIngressLinkPayload` | 1.109 us | | |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `isWorkspaceAccessAction` | 0.005 us | 3.632 us | 690.8x |
| `channelOwnsConversation` (legacy key, no D1) | 2.340 us | 2.171 us | 0.9x |
| `workspaceConnectPage` (GET page) | 2.595 us | 12.571 us | 4.8x |

The ingress action/target/actor classification and validation, channel
ownership precedence, private-link refusal/path/message projections, connect
page form/script/CSP/header rendering, urlencoded content-type and body
validation/normalization, route precedence, forward-response status mapping and
ordered submit/link payload descriptors now run in
`workspace_access_ingress.blood`. TypeScript retains Slack signature/canary
pre-checks, D1 resolution via `resolveChannelAgent`/`tenancyMode`, conversation
stub fetches, Slack replies, bounded request body reading/`TextDecoder`,
`randomWorkspaceAccessCapability`, `URL`/`Response` construction, logging and
async orchestration. Reused instead of duplicating: `workspace_access.blood`
validation helpers, `work_turn_link.blood` conversation-key pattern and form
decoding, `conversation_key.blood` percent decoding,
`workspace_profile.blood` encodeURIComponent, `tenancy.blood` key
parsing/prefix/mode, `control_plane.blood` JS string coercion,
`slack_forms.blood` number formatting, `conversation_admissions.blood` JSON
helpers and `abi.blood`. The module adds no top-level wasm initialization. The
legacy-mode allowance site for the removed `tenancyMode(env) === "legacy"` line
was deleted from `scripts/check-tenancy-boundaries.ts` (tenancy scan: 489 files,
17 allowlisted sites, 0 violations); no quality baseline was raised.

Verification for this wave: `bun run build:blood` produced 16,504,880 bytes
(sha256 `77d5d0f4bab91f0409e09db16874bc772adbd9d4ca2823104c6d2d64de6ffc8e`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,292 tests (10 new); targeted `bunx vitest run
test/tenancy-boundaries.test.ts test/agent-settings.test.ts
test/workspace-access.test.ts` passed 33 tests / 3 files; `bun test tests`
passed 1,418 tests / 188 files; `bun run typecheck`, `bun run check:quality`
(lint ratchet 741 existing identities; strict types 165 existing diagnostics;
DRY 43/355 at 40 and 29/262 at 50; telemetry; file size 4 existing) and
`bun run check:config` exited 0; `bun run build:ui && bun run
check:client-bundle` exited 0; `bun run test:workers` was left to parent
integration.

### Wave added on 2026-12-25 (GitHub workflow-run validation and projection decisions)

A 55-scenario differential run compared the archived `git archive HEAD`
`src/github-workflow-runs.ts` with the Blood-backed wrapper in the same Bun
process using mocked fetchers, fresh `Response` bodies and request inspection.
Repository/commit/token validation, fetch call counts, request URL/method/
redirect/headers/AbortSignal, provider repository identity failures, redirect
and error-status handling, ISO `updated_at` edges (fractions, offsets, 24:00,
date normalization, pre-epoch, lowercase `z`, 64-character cap), page bounds,
invalid-row filtering, duplicate run IDs, empty pages, truncation, name
trimming/control rejection/code-point limits, field order and
`GitHubWorkflowRunsError` name/message/code matched exactly (0 diffs).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 1000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm |
| --- | ---: |
| `githubWorkflowRunsConstants` | 2.946 us |
| `githubWorkflowRunsRequestPlan` (valid) | 12.210 us |
| `githubWorkflowRunsRequestPlan` (invalid) | 1.341 us |
| `githubWorkflowRunsRepositoryGate` | 0.828 us |
| `githubWorkflowRunsResult` (2 rows) | 22.108 us |

Same-process wrapper comparison (warmed, median of 7 rounds, mocked fetcher
returning a fresh 200 JSON `Response`):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `readGitHubWorkflowRuns` (valid, mocked fetch) | 160.729 us | 264.348 us | 1.64x |

Repository URL-to-slug extraction, commit/token validation, the workflow-run
GET request plan, repository identity gate, provider page validation,
push/SHA/repository row matching, nested ISO timestamp parsing, run schema
projection via the existing workspace GitHub CI schema, duplicate rejection and
truncation projection now run in `github_workflow_runs.blood`. TypeScript
retains GitHub network I/O via `readGitHubReviewRepository` and fetch,
`Headers`/`AbortSignal`/`readBoundedJsonResponse` and body cancellation,
response gate delegation, `GitHubWorkflowRunsError` construction/throw mapping
and async orchestration. Reused instead of duplicating: `github_review_source.blood`
(new public shared GET plan, authorization, lowercase-equality helpers and
existing response gate), `workspace_github_ci.blood` (new public run-schema
validator, run URL and public page limit), `workspace_repository.blood`
commit predicate, `conversation_admissions.blood` ordered JSON helpers,
`slack_forms.blood` number formatting and `abi.blood` helpers.

Verification for this wave: `bun run build:blood` produced 17,235,531 bytes
(sha256 `1d0d586febc73f76c74766d89183f3c9fb3440ac7e562dc56aefb051068f555d`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,351 tests (7 new in
`github_workflow_runs_tests.blood`); targeted `bun test
tests/github-workflow-runs.test.ts` passed 5 tests; `bun test tests` passed
1,426 tests / 189 files; `bun run typecheck`, `bun run check:quality`
(tenancy 505 files / 17 allowlisted / 0 violations; lint ratchet 1,312 files
with 741 existing identities, no new debt; strict types 165 existing
diagnostics, no new debt; DRY 43/355 at 40 and 29/262 at 50; telemetry; file
size 4 existing no growth) and `bun run check:config` exited 0;
`bun run build:ui && bun run check:client-bundle` exited 0; `bun run
test:workers` was left to parent integration.

### Wave added on 2026-12-25 (root workspace-access catalog and status decisions)

A 358-scenario differential run compared the archived `git archive HEAD`
`src/workspace-access.ts` with the Blood-backed wrapper in the same Bun process,
including a second 6,000-check randomized matrix of URLs, provider/connection
catalogs, Slack messages, status JSON bodies and projections through mocked
`fetch`. The matrix covered zod-equivalent provider/connection defaults,
trimming, URL/protocol/origin/safe-destination rules, duplicate catalogs,
provider prefix/URL workspace resolution (IPv4/IPv6/punycode hosts, dot
segments, backslashes, ports, credentials, query/hash), Slack link extraction
and ambiguity, key boundaries, fetch descriptor header order/byte limits,
status outcome mapping, body-cancel behavior, duplicate keys, redaction,
property-name rejection, array-index names, projection field order/dedupe/scalar
filtering, the `total` collection collision, 100-row slicing with full-row
validation, and the 32 KiB `JSON.stringify` UTF-16 length gate. Results, fetch
arguments/header order and cancel counts matched exactly (0 diffs).

Direct Blood decision calls via the typed backend (Bun 1.4.4, macOS arm64,
warmed, 5000 iterations, median of 7 rounds, microseconds per call):

| Operation | Blood via wasm |
| --- | ---: |
| `workspaceAccessRootProviders` | 5.393 us |
| `workspaceAccessRootConnections` | 8.572 us |
| `workspaceAccessRootResolve` (URL lookup) | 7.924 us |
| `workspaceAccessRootUrlFromSlack` | 9.374 us |
| `workspaceAccessRootValidKey` | 0.441 us |
| `workspaceAccessRootStatusPlan` | 4.631 us |
| `workspaceAccessRootStatusBody` (20-row projection) | 79.014 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `workspaceStatusProviders` | 1.012 us | 5.394 us | 5.33x |
| `workspaceStatusConnections` | 1.328 us | 8.627 us | 6.50x |
| `resolveWorkspaceStatus` | 0.337 us | 8.005 us | 23.74x |
| `workspaceURLFromSlack` | 1.741 us | 9.666 us | 5.55x |
| `validWorkspaceKey` | 0.225 us | 0.437 us | 1.95x |
| `readWorkspaceStatus` (20-row projection, mocked fetch) | 92.885 us | 152.181 us | 1.64x |

Root constants/regex patterns, Slack field-order projection, provider and
connection catalog validation, provider workspace-ID resolution, Slack link
canonicalization/single-workspace selection, key validation, status fetch
descriptor, response outcome mapping and status body parse/redaction/projection/
size gating now run in `root_workspace_access.blood`. TypeScript retains
WebCrypto capability generation, fetch/bounded response reading, `TextDecoder`,
`AbortSignal` timeouts, `Response` handling/body cancellation, error swallowing
and orchestration. Reused instead of duplicating: `workspace_access.blood`
`valid_workspace_access_key`, `abi.blood` JSON/trim/UTF-16/whitespace/hex
helpers, `conversation_admissions.blood` ordered JSON/object helpers,
`slack_forms.blood` `js_number_to_string` and `workspace_team_store.blood`
`wts_js_lowercase`. The WHATWG https URL subset covers origin/pathname/
credential/hash semantics used by the policy, including IPv4, IPv6 compression
and punycode labels; JSON duplicate keys are normalized last-wins before
redaction, and the size gate counts JavaScript JSON.stringify UTF-16 units.

Verification for this wave: `bun run build:blood` produced 16,715,439 bytes
(sha256 `e1c28a2e57a2171068b8cc7922819042e547886f0cd807a8f623260a5c9ad8d2`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,320 tests (10 new in
`root_workspace_access_tests.blood`); `bun test tests` passed 1,426 tests / 189
files; `bun run typecheck`, `bun run check:quality` (tenancy 497 files / 18
allowlisted / 0 violations; lint ratchet 741 existing identities, no new debt;
strict types 165 existing diagnostics, no new debt; DRY 43/355 at 40 and 29/262
at 50; telemetry; file size 4 existing no growth) and `bun run check:config`
exited 0; `bun run build:ui && bun run check:client-bundle` exited 0;
`bun run test:workers` was left to parent integration.
