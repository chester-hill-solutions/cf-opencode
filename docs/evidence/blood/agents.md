# Workspace authority, agent routes and browser grants

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](automation.md) · [Next](identity.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 5991–6616.
Results and references to “current” apply to the revisions described below.

- [Automation source index](#automation-source-index)
- [Private workspace forwarding](#private-workspace-forwarding)
- [Private Slack workspace replies](#private-slack-workspace-replies)
- [Project setup collector policy](#project-setup-collector-policy)
- [Slack access](#slack-access)
- [Slack automation destination](#slack-automation-destination)
- [Workspace revision snapshot builder](#workspace-revision-snapshot-builder)
- [Slack policy store](#slack-policy-store)
- [Automation schedule](#automation-schedule)
- [Agent automation pages](#agent-automation-pages)
- [Workspace manager authority](#workspace-manager-authority)
- [Workspace owner identity](#workspace-owner-identity)
- [Workspace project setup report ingress](#workspace-project-setup-report-ingress)
- [Agent display names](#agent-display-names)
- [Agent name route](#agent-name-route)
- [Agent name suggestions](#agent-name-suggestions)
- [workspace team routes](#wave-added-on-2026-12-25-workspace-team-routes)
- [Workspace setup report forwarding](#workspace-setup-report-forwarding)
- [Agent preferences route](#agent-preferences-route)
- [Agent Internet bounds route](#agent-internet-bounds-route)
- [Public agent tool route](#public-agent-tool-route)
- [Agent provider route](#agent-provider-route)
- [Agent provider store](#agent-provider-store)
- [Browser agent access](#browser-agent-access)
- [Agent browser access grants](#agent-browser-access-grants)
- [Agent access selection store](#agent-access-selection-store)
- [Browser agent access and switching](#browser-agent-access-and-switching)

## Migration notes

### Automation source index

`src/automation-index.ts` uses `src/blood/api-automations.ts` to call
`automation_index` for owner checks, routing, scan selection, archival and
page composition. `automation_index_expired` compares timestamps as doubles.
The host retains storage calls, request parsing and response construction.
A failed archive leaves the start marker unset. Cleanup uses the provisional
namespace so a concurrent pin survives. Valid ASCII keys use native sorting;
unexpected legacy keys use the shared UTF-16 comparator.

Against `28d24101`, 1,208 Bun comparisons matched, including malformed
agents, missing timestamps, page overlap, storage failures and 100-row batch
boundaries. In seven warmed rounds of 200 calls, median time in µs changed
from 1.56 to 1.19 for ownership, 7.14 to 20.12 for a mocked page and 155.29
to 61.30 for archiving and pruning 101 rows. These exclude network latency.
### Private workspace forwarding

`src/workspace-peer.ts` obtains the route, bearer requirement, body limit,
timeout and failure statuses from `workspace_peer.blood` via the file-tools
portal. Only a configured flag crosses this planning boundary. The existing
bearer check runs before an unavailable-origin response. The registry and
peer share a loopback parser; only peers accept padded ports or a final slash.

All 1,260 comparisons against `28d24101` matched for status, body consumption
and forwarded requests, including the 8,192 and 106,496 byte limits. Timings
were noisy: alternating 16 warmed rounds of 80 mock forwards with collection
before each round gave medians of 20.6 µs before and 28.6 µs after.
### Private Slack workspace replies

`workspace_access_ingress.blood` supplies the ephemeral reply plan, missing
credential error, unfurl flags and strict acknowledgement verdict. The host
retains the token, message and actor fields, and the literal response read
arguments because Bun includes the expression in its TypeError for JSON null.
All 216 mocked comparisons against `28d24101` matched, including request body
order, lone surrogates, transport failures and malformed acknowledgements.
Seven warmed rounds of 100 mock deliveries measured 7.46 → 8.79 µs median.
### Project setup collector policy

`src/workspace-project-setup-policy.ts` uses the setup routes portal and
`workspace_check_collector.blood` to validate token length, alias and character
facts, collector UUID, approval byte limit and runner platform. The binding
values for API and MCP tokens stay on the host. The existing approval parser
runs before the platform decision. All 652 comparisons against `28d24101`
matched, including the 8,192-byte boundary, Unicode whitespace and omitted
runner. Seven warmed rounds of 200 valid approvals measured 34.12 → 34.90 µs
median including the existing digest calculation.

### Slack access

`slack_access.blood` runs after the existing Slack actor verdict and refusal
log. It reuses tenancy parsing and prefix construction, requests binding,
channel and selected-user checks in order, then decides whether the phase
requires current membership. Only explicit null bypasses policy verification.
The host keeps credentials, directory and Slack HTTP, timeout, callbacks and
native list operations. Reading the directory result's policy stays inside the
retry boundary; malformed lists reject only when the plan reaches them.

A temporary Bun 1.4.4 differential against `git show cccee6b7:src/slack-access.ts`
matched all 890 outcomes and ordered traces (fixed log timestamps), including
absent and null policies, malformed results, tenant/channel mismatches, actor
refusals, all phases and paged membership. Median microseconds per call with
mocked I/O, fixture setup and tracing (two warm-ups, seven alternating batches
of 500, before → after): legacy 1.25 → 2.92, null policy 4.32 → 6.26,
selected intake 4.68 → 12.14, selected dispatch 6.65 → 15.01. The staged
checks add Wasm calls to preserve native short-circuit errors.

`build:blood` produced 18,071,536 bytes with zero imports, SHA-256
`87dbb000a4aefeb227ce54dc0090f54f2f5e41d0a93ef2733ca2c2ffd43671a0`.
`check:blood` passed with zero lint findings; `test:blood` passed 1,434 tests
(five new).
Seven targeted Bun suites passed 97 tests. Typecheck and quality passed without ratchet changes.

### Slack automation destination

`slack_destination.blood` checks the seven registry fields, matches the
conversation and scope with `is_conversation_key` and
`automations_same_scope_values`, builds the thread URL, and verifies Slack's
identity and permalink responses. The host enforces the 4,096-code-unit
limit before JSON parsing, checks token presence before calling the existing
Slack actor verdict, and owns credentials, abort signals, HTTP and bounded
response parsing. The portal projects only the fields needed from Slack.
JSON-escaped string contents preserve lone UTF-16 surrogates; scope lengths
are measured before escaping. Missing binding IDs remain distinct from null.

A temporary Bun 1.4.4 differential against
`git show 056d0ca1:src/slack-automation-destination.ts` matched 1,283
outcomes including field order, environment reads, mocked fetch traces and
errors. Median microseconds per call before → after (two warm-ups, seven
alternating batches of 1,000, or 150 for mocked verification): authorized
resolution 1.69 → 6.61, team denial 1.43 → 4.32, view 0.16 → 1.91,
verification 20.40 → 26.25. The additional serialization and Wasm calls
cost most on the synchronous paths.

`build:blood` produced 18,083,716 bytes with zero imports, SHA-256
`fe9b54f57ae1a4b60881052ed01bc10e601f37c7436bdfe9d07ea73acdd559cf`.
`check:blood` passed with zero lint findings; `test:blood` passed 1,437
tests (three new). Five targeted Bun suites passed 36 tests.
Typecheck and quality passed without ratchet changes.

### Workspace revision snapshot builder

`workspace_revision_snapshot.blood` owns the revision identity, commit
framing, snapshot fields, file and object limits, and Git tree plan.
The grant path validator already enforces the same ASCII grammar, protected
names, 240-byte ceiling and 32 components. The planner groups siblings by
folded name, accepting a repeated directory only with identical spelling.
The flat node list ends with the root. Each node lists file indices and
child nodes in launch order; its sorted headers point back into those two
result arrays. A directory sorts with a trailing slash, while an ASCII
filename sorts as if terminated by NUL.

The host checks native shape, own properties, UTF-16 and typed arrays in
read order. It copies sources only after collision checks, executes the
existing concurrent digest calls, packs raw OIDs and bytes, and sends the
ordered objects to the existing snapshot verifier. Only metadata and OIDs
cross the new ABI. The verifier still receives the full snapshot.

Against `git show cb5ca1a6:src/workspace-revision-snapshot.ts`, 518
differential cases matched, comparing serialized results or error names and
messages, digest inputs in call order, verifier input, and selected getter
traces. Cases included SHA-1 and SHA-256, malformed UTF-16, byte limits,
source mutations and a 64-file, 32-component tree. Median Bun microseconds
before → after (two warm-up batches, seven alternating measured batches):
path 0.14 → 0.32 (100,000 calls), empty 140.66 → 138.42 and eight files
313.37 → 288.90 (300 calls), 64 files 2385.94 → 2703.54 (80 calls).
Files were 128 bytes across four directories. Timings varied under load;
the boundary adds encoding and plan allocation.

`build:blood` produced 18,130,273 bytes with zero imports, SHA-256
`e6db753fd95ea3442f44a3207cb3da4059777dc84832a2a3c531ccd511f11746`.
Blood check and lint passed with zero findings, 1,441 Blood tests passed
(four new), and three targeted Bun suites passed 50 tests. Typecheck and
quality passed without ratchet increases.

### Slack policy store

`slack_policy_plan` in `blood/backend/slack_policy_store.blood` uses the tenancy
ID validator and Slack allowlist matcher. The host runs D1, Durable Object
storage, environment reads, UUID generation, hashing and HTTP responses.
Internal reads without a save skip D1. A saved policy must pass strict shape
checks before the internal scope comparison. Only writes require uniqueness,
mode consistency, exact DM agreement and bound IDs, all before checking the
revision. Browser reads hide stale bindings; internal scope changes return 409.

The host supplies `JSON.stringify` scope strings and hashes the original
`[bound, channels, revision, operator]` tuple. Blood returns selected row indices
in database order. The write receipt preserves submitted ID order and uses
schema field order, while reads use binding order and put `userIDs` first.

Against `git show 1dcb6adb:src/slack-policy-store.ts`, 1,793 mocked cases
matched on response bytes, status, headers, thrown errors and ordered D1,
storage, UUID and digest calls. Bun 1.4.4 median µs/call before → after
(two warm-ups, seven alternating batches of 500, four bindings, real SHA-256):
missing internal 1.10 → 2.85, configured internal 2.93 → 17.29,
browser read 22.45 → 41.83, save 45.53 → 69.48. These include the JSON ABI
and exclude remote I/O.

Wasm: 18,101,390 bytes (+26,591), zero imports, SHA-256
`9068f29988e571de5481d33e38d0a8eb2c57315ffc8c3def1293d280219dff52`.

### Automation schedule

`automation_schedule.blood` compiles the validated local clock or five-field
cron into calendar and clock masks. It shares the cron parser and matching
rules, the automation timing error text and the Gregorian civil date helper.
Only the compact pattern crosses as JSON. The remaining exports take scalars:
`schedule_start` advances the processed cursor or pauses the search;
`schedule_day` and `schedule_minute` resume after the previous result
(NaN starts a pass and marks exhaustion); `schedule_disposition` applies
activation, end-of-year-9999, direction and five-minute lateness gates.

`src/automation-schedule.ts` retains Zod, native date validation and Intl.
It runs the forward pass before the backward pass, samples offsets around
each requested day and submits only the first successful round trip in
descending offset order. A rejected first fold consumes that minute; a gap
or skipped day resumes the search. No timezone database, host imports or
per-search mutable state are required in Wasm.

### Agent automation pages

`agent_automations.blood` checks cursor multiplicity, registry size and
continuation, validates schedule shape and classifies settled reads. The host
uses `automationSource` and `AUTOMATION_PAGE_SIZE` from the shared index.
It checks size before inspecting keys and completes registry validation before
calling any conversation. The ABI takes scalar facts; full schedule objects
stay in TypeScript, preserving extra fields and source order. The cached JSON
contract supplies errors, timeout, cache policy and the legacy discovery flag.

Rejected reads (including malformed schedules) are unavailable. Only a
successful JSON null can trigger provisional cleanup. The host awaits that
best-effort delete and keeps the registry cursor even on an empty page.

Against `b457a0b1`, 37 mocked cases matched on response or exception and
ordered settings/conversation calls. Bun 1.4.4, microseconds per request,
range of three run medians (two warm-ups then seven alternating batches of
200 per implementation; mocked fetch, real Response and AbortSignal):

| Case | Original | Blood |
| --- | ---: | ---: |
| Foreign cursor | 3.80–12.00 | 3.87–13.25 |
| Empty registry | 4.59–18.29 | 4.52–5.45 |
| One schedule | 8.14–17.26 | 8.34–24.90 |
| Twelve mixed reads | 38.74–89.11 | 50.32–153.54 |

These local timings were noisy and exclude network latency. Standalone build
on that base: 18,111,370 bytes (+1,132), zero imports.

### Workspace manager authority

`src/workspace-authority.ts` skips non-session actors and calls
`activeBrowserAgent` once for a session. Responses and missing selections
return `undefined`; thrown lookup errors propagate. The team portal sends
only the requested, active and optional bound tenant/agent ID pairs and the
selected role to `workspace_manager`. Requests, environment bindings, cookies
and actor metadata stay on the host.

`workspace_authority.blood` uses tenancy's exact `AgentRef` equality. The
active pair must match before admin can win. Every other role requires a
matching personal binding for owner. The host maps a null decision to
`undefined`. The standalone Wasm build has zero imports and is 18,128,330
bytes (+16,960 from `e5c07f27`).

Against that revision, 198 mocked cases matched on return or thrown error
and lookup count and arguments. The harness also checked for secret markers
in portal inputs. Bun 1.4.4 timings below are ranges of three run medians
in microseconds per call, with two warm-up and nine measured batches of
3,000 calls per implementation, alternating order. The mock excludes
storage and network time. JSON and Wasm add overhead for active selections.

| Case | Original | Blood |
| --- | ---: | ---: |
| Bearer | 0.082–0.113 | 0.085–0.098 |
| Missing active | 0.113–0.737 | 0.110–0.155 |
| Bound admin | 0.117–0.300 | 2.194–9.504 |
| Bound owner | 0.120–0.124 | 1.470–7.678 |
| Tenant mismatch | 0.112–0.121 | 1.800–2.292 |

### Workspace owner identity

`workspace_authority.blood` supplies the missing-tenancy error and returns
either `null` or the ordered field names for the owner hash. The workspace
team-store portal passes JavaScript truthiness flags and three f64 values,
using NaN for non-numbers to prevent Wasm coercion. Blood checks the full
signed safe-integer range. D1, `JSON.stringify` of the original values and
`sha256Hex` stay on the host, preserving even unpaired UTF-16 surrogates.

A temporary differential against `da30357b` matched all 120 cases with
mock D1, comparing SQL, bindings, digest bytes, results and exceptions.
Cases included absent authority, database failure, absent rows, falsy and
non-string IDs, fractional and non-finite dates, and safe-integer boundaries.
Bun 1.4.4 median microseconds per call (two warmups, nine measured batches
of 1,000, alternating order, mock D1 and real WebCrypto): missing row
0.160 → 0.509; valid owner 1.809 → 2.865. These timings exclude D1 latency.

### Workspace project setup report ingress

`workspace_project_setup_ingress.blood` matches the collector path, checks
access and configuration in order, decodes the key with `wcc_setup_key`,
and selects collector replies or the actor forwarding plan. The new ABI
takes raw path, method and key text plus flags. The host retains bearer
verification, configuration lookup, bounded reads, fatal UTF-8 and JSON
decoding, report parsing, digest computation, HTTP and exception handling.
It compares the collector ID before reading the approval digest and passes
only equality flags. A route miss still returns `undefined` synchronously.

A temporary Bun differential against `bbfe9782` matched 480 cases across
24 paths and 20 scenarios, checking synchronous misses, status, headers,
body, call order, forwarding arguments and exceptions. It mocked config,
stream reads, report parsing, hashing and forwarding. Bun 1.4.4 median
microseconds per call (two warmups, nine measured batches of 1,000,
alternating order): route miss 0.035 → 0.892, unauthorized 0.836 → 2.113,
mocked success 2.206 → 3.195. These timings exclude actor latency.

### Agent display names

`src/agent-name.ts` uses the existing browser-compatible work portal alongside
the name quota methods. The host checks the JS type and reports the raw
Cc/Cf/Cs/Zl/Zp property match to `agent_name_accepts_raw` before NFC or UTF-8
encoding, preserving unpaired surrogate rejection. It then supplies NFC text,
the L/N/Extended_Pictographic match and the public literal limit (64) to
`agent_name`. Collapsing whitespace cannot change that match. Blood uses
`collapse_text`, counts Unicode scalars and returns the label or zero bytes
for rejection. Both settings and the Worker use this path. All seven browser
entry points retained identical Bun metafile input sets against `379fcd17`;
settings and workspace already loaded the shared Wasm runtime.

A temporary Bun 1.4.4 differential matched 1,199,656 cases against `379fcd17`:
every single code point, every UTF-16 unit between text, 20,000 mixed strings,
long inputs and non-strings. Median µs/call (three warmups, eleven alternating
batches of 20,000): decomposed accented label with spaces 0.526 → 0.727,
64 tree pictographs 1.604 → 2.547, lone surrogate rejection 0.022 → 0.024.

### Agent name route

`agent_name_route.blood` takes binding and ownership facts, the method and
pathname, body shape and the changed-row count via `api-agent-name-route.ts`.
Home selection takes precedence even when it matches the default. A separate
unowned default allows only a read without suggestion discovery. The browser
caller still checks delegated roles and the selection epoch. Session IDs,
credentials, suggestion payloads and the previous label stay in the host.

The host reuses tenancy validation and name normalization. It queries verified
ownership before reading a body (4096 bytes, 5 seconds) and preserves the one
conditional D1 update checking the previous name, owner and verified email.
Blood selects errors including conflicts for any count other than one.

A temporary Bun 1.4.4 differential against `47d15f2f` matched 3,852 cases
(status, headers, response bytes, body consumption, SQL/binds and suggestion
calls with mocked effects). Median µs/request before → after, three warmups
then eleven alternating batches of 3,000: personal GET 2.28 → 2.33,
rename 15.35 → 14.65, default GET 2.25 → 2.36, missing binding 2.15 → 2.32.
These timings exclude live D1 and provider latency.

### Agent name suggestions

`agent_name_suggestion.blood` chooses the quota schema and empty-request
default, checks managed credential cardinality, plans quota approval and
routes the result. Failed reads always return 503. Only mutations expose
409/429, and PUT can reach Settings without approval so the existing quota
transaction can allow a limit reduction. POST requires a live model before
reservation. Blood builds the fixed provider JSON in wire order, including
`reasoning_effort` only for Luna, and validates completion facts and the
one- or two-word grammar.

`api-agent-name-suggestion.ts` passes scalar facts, method, model and Unicode
classes. The host reuses the quota schemas, model list and `normalizeAgentName`.
It checks key syntax and rejects NFC key echoes before passing text to the
shared normalizer. Printable ASCII keys contain no whitespace, so collapsing
spaces cannot create a new match. The host keeps the provider store, key,
revision headers, grants, bounded HTTP reads, cancellation and response
serialization. The suggestion ABI never receives a credential or grant.

A temporary Bun 1.4.4 differential matched `b6899ad0` on 2,565 cases
including malformed inputs, mixed Unicode, store and live-model failures,
quota errors and provider replies. It compared status, headers, response
bytes, exceptions and ordered mock calls including request bodies. Median
µs/request before → after (three warmups, eleven alternating batches of
3,000): invalid POST 1.32 → 1.60, GET 5.85 → 6.13, successful POST
21.54 → 21.73. No live provider or Settings latency was measured.

### Wave added on 2026-12-25 (workspace team routes)

`workspace_team_request` plans team, bootstrap and Slack operations before
the host reads a body. Its second phase checks object shape before tenant
or invitation role. Bootstrap shares the directory store's action allowlist.
Only team routes validate the request tenant; bootstrap and Slack retain
their caller-supplied scope. The portal passes ASCII control fields and
presence flags. Request parsing, opaque JSON, Settings calls, D1 rows and
selector assembly with JavaScript `join` stay in TypeScript.

An omitted selector discovers hints, retaining duplicates and input order
while isolating each lookup failure. Null and empty selectors return no
options. Explicit selection bypasses hints and propagates lookup errors.
A 403 suppresses options before JSON parsing. Only a live member or admin
with a truthy incarnation reaches the ordered agent query.

Against `git show c2d70706:src/workspace-team-route.ts`, 2,632 Bun cases
matched with mocked Settings and D1. Comparisons included status, headers,
body text and consumption, returned options, thrown names and messages,
outbound payloads and ordered binding calls. Cases covered malformed JSON,
4,096/16,384-byte limits, invalid UTF-16, tenant boundaries, roles,
incarnations, rejected hints and duplicate tenants.

Median microseconds per mocked call before → after (two warm-up and seven
alternating measured batches of 300): members GET 5.19 → 10.03, bootstrap
invite 15.30 → 19.75, selected options 3.72 → 8.99, six hints 25.81 → 45.61.
The extra JSON calls add overhead per lookup. These timings exclude real
binding latency.

The 18,114,950-byte Wasm has zero imports and SHA-256
`a534e733bc1649c526b9ff84986b34dcfc3f58392e47cb3e44a6181fba436f51`.
Blood check and lint passed, as did 1,445 Blood tests (four new) and 25
targeted Bun tests across four suites.

### Workspace setup report forwarding

`workspace_setup_report_forward.blood` supplies the cached POST plan, decides
whether to read an upstream acknowledgement, and returns 503 on either
mismatch or 200 on success. A zero result after comparing request IDs asks
the portal to read the expected digest. The existing offline setup parser
validates and orders the acknowledgement fields before comparison.
TypeScript keeps binding lookup, path interpolation, opaque body serialization,
native JSON errors and response construction. Non-OK responses pass through
unread with their identity intact.

Against `12043d6c`, 5,670 mocked Bun cases matched on binding arguments,
getter order, response identity, body consumption, headers, status, text
and errors. Cases included malformed replies, unpaired surrogates, cyclic
bodies, BigInt and injected failures. Median microseconds per call before
→ after (two warm-ups, seven alternating batches of 500): upstream 503
0.38 → 0.44, matching acknowledgement 3.23 → 5.57, request ID mismatch
2.89 → 3.08. These measurements exclude binding latency.

The 18,117,007-byte Wasm has zero imports and SHA-256
`a97107e604c2eddfbaefc4070c5d9cb30548262aa880b7e10eceb332ab3b4710`.
Blood check, lint and 1,447 tests (two new), 18 targeted Bun tests,
typecheck and quality checks passed.

### Agent preferences route

`agent_preferences` accepts UTF-8 JSON and returns a JSON plan (`-2` for
an unreadable envelope or unknown step, `-1` for insufficient output).
`gate` checks agent scope, snapshot validity and method in order. `revision`
authorizes reading the live-model header. `select` checks the projected
request keys, expected version, model, streaming and polling. `repository`
and `branch` map validation failures to field errors. `finish` compares
the five normalized preferences and the network and policy change flags,
returning the current view or a single incremented version.

The host keeps the explicit public projection, native exceptions, header
and body reads, clock and serialized save. It calls the existing Blood
repository, Internet and owner-policy validators in order, and uses
`changedPolicy` before merging owner overrides. The new ABI never receives
the full settings, onboarding record, raw repository input or arbitrary
nested request values. The host preserves JSON property order and own
`undefined` values in the save object.

Against `f1b80234`, 3,369 mocked Bun cases matched on method, body and
header reads, save keys and values, errors, response status, headers and
text. Median microseconds per call before → after (two warm-ups, seven
alternating batches of 500, no storage latency): GET 2.18 → 3.35, unchanged
PUT 11.09 → 20.97, changed PUT 11.59 → 20.71, stale PUT 2.95 → 7.39.
The extra JSON crossings cost up to about 10 µs in these measurements.

The 18,131,589-byte Wasm has zero imports and SHA-256
`19daaf726ab08907303b9353c8de4843673d673014796b5148897d39f978638f`.

### Agent Internet bounds route

`agent_internet_route` consumes UTF-8 JSON and returns a JSON action plan
(`-2` for malformed envelopes or unknown steps, `-1` for short output).
`operator` gates the tenant lookup, `access` checks membership before the
settings binding, and `dispatch` selects GET or a 16,384-byte, 5,000-ms read.
`forward` uses the host's JavaScript truthiness flag. The host reserializes
truthy JSON, including arrays and primitives, for the private PUT.

`gate` reuses the agent preferences scope and method checks. `validate`
requires exactly two keys and a safe integer `expectedVersion`; `compare`
checks the current version before the existing `parse_internet_policy`
export runs. `policy` maps its errors to 400. `finish` consumes the host's
ordered `JSON.stringify` equality flag, so a no-op avoids the clock and
write. On change, `increment` reuses preferences version arithmetic after
the host copies settings. Only scalar facts reach the route export.
The host retains opaque settings, the ordered `version`, `internetBounds`,
`internet` projection, HTTP, database access, clock and serialized storage.

A Bun differential against `f2218d2e` matched 1,024 mocked cases, including
response bytes, settings reads, binding access, forwarded bodies, writes and
rejections. Median local microseconds per request (original → port, seven
warm batches) were 1.78 → 3.79 for private GET, 3.14 → 9.78 for unchanged
PUT, 3.40 → 12.52 for a save, 1.88 → 5.88 for operator GET and 13.69 →
16.39 for operator PUT. These measurements include request construction
and mock I/O. The 18,137,946-byte Wasm has zero imports and SHA-256
`6997e1865c639c582a8e037d95b2658cf2c7f5ebd1bc4f24214a76039ec10afd`.

### Public agent tool route

The Worker classifies agent tools as `api` and checks the exact path after
body admission. Blood's `public_agent_tool_paths()` supplies both the cached
access table and the `agent_tool_route_matches` Wasm export. The host uses
the cached list for `isAgentToolRoute` and `backend.agentToolRouteMatches`.
Direct calls to `agentToolRoute` skip this check. `agent_tool_route_key` runs `safe_decode_text`,
consumes one leading BOM as the previous host decoder did, then applies
`is_conversation_key`. It returns JSON containing `key` or the 400 status
and error body. Invalid keys resolve before URL parsing or binding access.

The host parses the URL and passes only its pathname to `agent_tool_route_target`,
which strips one initial `/api` even in `/apiary` and prepends the conversation
origin. `agent_tool_route_omit_body` checks GET on the first probe and HEAD
on the second, preserving short-circuit getter order. The host keeps token
and header access, the request stream, response construction and binding
calls. Returning the fetch result directly preserves synchronous failures
and promise identity.

Against `55aa4094`, 5,040 mocked calls matched in Bun, including effect order,
throws, rejections, forwarded headers and body identity. Median microseconds
per call across seven warm 10,000-call batches with reused requests and mock
bindings (original → port): path match 0.017 → 0.179, malformed `%` 8.411 →
0.859, GET 3.849 → 2.038, POST 3.279 → 6.259. These local timings exclude
network I/O. The zero-import Wasm was 18,143,014 bytes, SHA-256
`6448a8dc18e41ecb40a5f1e1a377af9461d714d8fc56d7e786dcad23d3b7711f`.

### Agent provider route

`blood/backend/agent_provider_route.blood` shares `AP_PROVIDER_PATH`,
`safe_decode_text` and the turn-model segment grammar. `agent_provider_route`
classifies the raw GET path or decoded integration segments. `discard` still
consumes a bounded POST body. `agent_provider_body` checks field counts,
replacement IDs, device method and printable secret lengths.
`agent_provider_constants` supplies limits, header names and error responses.
`agent_provider_model` plans the Settings and live catalogue steps;
`agent_provider_select` uses scalar flags per entry to preserve short-circuit
approval, list order and duplicates.

`src/agent-provider-route.ts` owns streams, HTTP, headers, credentials, OAuth
codes, session hashing and command construction. It uses the host-only
`settings-usage-ledger` SHA-256 helper so even hex encoding keeps the digest
outside Wasm. The existing `isTurnModel` validates the candidate on a version
match. The host sets revision before parsing models and adds the live model
only after approval, then submits the Settings PUT.

Against `9c566f74`, 3,750 mocked Bun comparisons matched, including effect
order and errors. Median microseconds per call over seven alternating warm
1,000-call batches (original → port): GET 7.42 → 12.04, key POST 18.51 →
25.19, save 4.31 → 6.83, list 3.07 → 4.06. These local timings exclude
network I/O and vary with host load. The zero-import Wasm is 18,201,293 bytes,
SHA-256 `602bb1e145c9deb2c23a313553f74c0c633a169bb164bc768d40aae787140aee`.

### Agent provider store

`agent_provider_store.blood` uses the provider path and the existing tenancy
key helpers (via `src/agent-provider-store.ts`). The typed portal sends only
scalar facts, clock values, booleans and local integer tags. Blood checks the
next revision and UTF-16 ciphertext length, orders replacement and tombstone
slots, and selects the first OAuth expiry. The host keeps vault operations,
decrypted revision comparison, credential equality and the single storage put
that updates onboarding without advancing the preferences revision.

After listing, the host samples the clock once per OAuth entry. Blood orders
eligible local and desired slots, protecting pending account labels or limiting
workspace removals to managed integrations. The host waits for all removals
before projecting and installing entries against the original list. Blood
specifies blank refresh, zero expiry and the organization inclusion flag;
the host binds access, method and optional string organization locally.

Against `0790589e`, 4,564 mocked Bun comparisons matched, including errors,
clock reads and effect order. Median µs/call in seven alternating warm batches
of 1,000 (original → port): PUT 4.44 → 1.35, save 6.00 → 6.98, reconcile
1.93 → 13.78 (seven local and seven snapshot entries). Timings varied under
load and exclude real crypto, storage and network latency. Zero-import Wasm:
18,250,251 bytes, SHA-256
`d72ab6f2b5632bc1b364a536938a437404b11723a99f6fbed3aff353107576c6`.

### Browser agent access

`browser_agent_access.blood` gates session admission, session freshness before
lookup, and scope freshness after lookup. It selects the full home binding
only for an exact active tenant/agent match and reuses the tenancy parser to
defer namespaced conversations. The typed portal reads header names, cache
policy and error responses once. The host extracts the exact URL segment,
uses `safeDecode` and falls back to `requestTenantID`. Only that decoded
candidate and boolean facts cross the ABI. Session IDs, scope values, user
data, agent records, CSRF and HTTP stay on the host. Returning the original
selection preserves optional fields; switching still forwards the original
response and maps only promise rejection to unavailable.

Against `4e558b90`, 10,572 mocked Bun comparisons matched across all five
exports, including header and lookup order, missing and empty values, URL
escapes, response bytes and exceptions. Median µs/call (seven alternating
warm batches of 1,000, original → port): namespaced URL 4.17 → 0.78,
active 0.25 → 0.27, context 0.82 → 0.91, personal 0.28 → 0.34, switch
0.55 → 0.41. These exclude real I/O and CSRF generation. Zero-import Wasm:
18,252,043 bytes, SHA-256
`47233d593c2ba27d0795208a155183bd035fdbde7c039d6352782900fd9b367b`.

### Agent browser access grants

`agent_access_grant.blood` selects admin forwarding, internal reads, identity
checks, invalidation and revision-guarded writes. The store checks the pinned
identity before reading a body or returning mappings. Missing or changed
identity triggers invalidation; failed lookups propagate without a write.
POST compares all three recipient fields. A stale revision takes precedence
over overwrite and shape errors, and revoking an empty grant keeps its revision.

`api-agent-access-grant.ts` passes method, scalar facts and four candidate ID
strings. Blood reuses the branch grant parser's `cursor_string` helper and
tenancy validators. Its ordered field lists select the fingerprint inputs,
grant, recipient, browser access, receipt and log event. The host retains
email, headers, credential material, SQL, digests, UUIDs, clocks and Settings
I/O. One storage put writes state and audit together. Only after success does
the host log action, revision and previous revision.

A temporary differential against `744c03b2` matched 1,398 cases on response
bytes, headers, status, body consumption, exceptions and ordered mock effects
including SQL, bindings, storage, logs and Settings calls. Bun 1.4.4 median
µs/request before → after, three warmups then eleven alternating batches of
1,500 with mocked storage and D1: empty GET 3.99 → 4.27, successful PUT
31.28 → 32.49, authorized POST 22.83 → 24.01.

### Agent access selection store

`agent_access_store.blood` selects team, shared grant or scoped session routes,
checks stored choices before method dispatch, and gates the binding read on a
valid POST with a matching scope. Only a live binding matching the session,
user and Settings owner permits a write. `choice_failure` preserves the empty
403/405 responses and the ordered `code`, `error` conflict body.

`api-agent-access-store.ts` passes the route head, suffix length and alphabet
check, tenancy facts, string lengths (-2 null, -1 other non-string), presence,
truthiness and strict equality flags. The host retains session IDs, native URL
handling, binding parsing, request JSON, opaque extra fields, UUID generation,
storage, database and HTTP. The Settings queue still serializes compare-and-set.

A temporary differential against `036f20bd` matched 883 cases on status,
headers, response bytes, body consumption, exceptions and ordered mock
storage, UUID and SQL calls. Bun 1.4.4 median µs/request before → after
(three warmups, 51 alternating batches of 400, mocked storage): initial GET
2.43 → 2.56, successful POST 5.08 → 5.93. These local timings exclude real I/O.

### Browser agent access and switching

`agent_access.blood` checks binding and selection facts, plans shared reads,
and chooses the active reference, role source and switch revision. Each team
row supplies four comparison bytes (home, default, current selector, target).
The returned indices preserve discovery order and first matches. Home rows
are removed before deciding whether a default team hides the legacy grant.
A stale revision leaves the active agent null. An explicit null selects home;
the old undefined-revision comparison is preserved for missing fields.

`api-agent-access.ts` applies ordered field lists with the grant projection
helper. Only team selections include a role in active access. The host keeps
session IDs, headers, credentials, SQL, HTTP, and the actual scope and revision
values. It verifies ownership and reads the choice concurrently, then starts
grant and team reads in that order. Session discovery tolerates grant errors
and individual workspace failures. Personal access needs no shared queue.
Switching checks freshness before availability and posts a null revision for
home. The selection store still owns the serialized compare-and-set.

A temporary Bun differential against `fae695e9` matched 8,910 mock cases on
object keys and order, response bytes and headers, body consumption, errors
and ordered SQL and Settings calls. Bun 1.4.4 median µs/call before → after
(three warmups, 51 alternating batches of 400): active home 4.77 → 7.50,
session with three workspaces 57.52 → 43.94, team switch 110.15 → 140.02.
These timings include mock construction and recording. They varied across
runs under local load and exclude network and database latency.
