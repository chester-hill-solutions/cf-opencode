# Objectives, feedback, settings and Worker ingress

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](brokers.md) · [Next](dispatch.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 7635–8181.
Results and references to “current” apply to the revisions described below.

- [Objective plan](#objective-plan)
- [Request and response body limits](#request-and-response-body-limits)
- [Live objective spending checks](#live-objective-spending-checks)
- [Objective integration](#objective-integration)
- [Objective claim and recovery](#objective-claim-and-recovery)
- [Harness feedback configuration](#harness-feedback-configuration)
- [Workspace and branch credential lifetime](#workspace-and-branch-credential-lifetime)
- [Harness feedback routes](#harness-feedback-routes)
- [Public message ingress](#public-message-ingress)
- [Linux Stow release candidate and upstream status](#linux-stow-release-candidate-and-upstream-status)
- [Harness feedback GitHub issues](#harness-feedback-github-issues)
- [Auth provider dispatch and public permission replies](#auth-provider-dispatch-and-public-permission-replies)
- [Repository broker calls](#repository-broker-calls)
- [Settings operator source inventory (2026-12-26)](#settings-operator-source-inventory-2026-12-26)
- [Settings current budget and container leases (2026-12-26)](#settings-current-budget-and-container-leases-2026-12-26)
- [Settings retention and OAuth expiry (2026-12-26)](#settings-retention-and-oauth-expiry-2026-12-26)
- [Slack control history and event deduplication](#slack-control-history-and-event-deduplication)
- [Conversation request dispatch](#conversation-request-dispatch)
- [Worker ingress and operator forwarding](#worker-ingress-and-operator-forwarding)
- [Settings reservation cancellation and usage cutover](#settings-reservation-cancellation-and-usage-cutover)
- [Worker readiness and API resources](#worker-readiness-and-api-resources)
- [Conversation budget hold transitions](#conversation-budget-hold-transitions)
- [Conversation permission snapshots and delivery](#conversation-permission-snapshots-and-delivery)

## Migration notes

### Objective plan

`blood/backend/objective_plan.blood` validates the strict manifest, projects
fields in `objective-plan-v1` order and calls `branch_targets_value` for
contract then consumer. Invalid plans precede repository errors, canonical
repository comparison and missing-target errors. Goal and detail limits come
from `work_order.blood`. After JavaScript whitespace trimming, Zod 4.6.7
counts Unicode code points for `.max()` (including one per lone surrogate).

`src/blood/api-objective-plan.ts` snapshots properties without calling
`toJSON`. The zero-import `objective_plan` export receives JSON with `true`
reserved for explicit `undefined`; actual booleans become invalid `null`
inputs. It returns an error string or the ordered input and two targets.
The portal restores explicit undefined properties and original UTF-16 units
before `src/objective-plan.ts` uses `JSON.stringify`, CHS `hashOpaqueToken`
and the existing queued `turnDigest`. Absent fields remain absent.

Against f4539d3c, 671 local comparisons matched on errors, deep equality
and serialized order on the feature branch. Its CHS auth import brought
Node-only crypto into the browser receipt page. Integration restored the
original Web Crypto calls and concurrent turn hashing. With this correction,
Bun 1.4.4 measured fixture preparation at 86.49 → 80.88 µs and blank goal
rejection at 5.10 → 6.31 µs (median of five 500-call batches after 100
warmups, including hashing and the Wasm boundary).

### Request and response body limits

The request body portal shares a strict byte ceiling between declared
lengths and stream chunks. An invalid numeric header does not bypass the
actual size check. Blood selects the public JSON result and error strings
from status and type facts. Payloads stay on the host, which also owns
UTF-8 decoding, JSON parsing, the abort deadline and stream cancellation.
The CHS HTTP schema parser accepts a body and validates its contents.
These adapters must preserve the original JS value and native errors
while enforcing a byte cap before parsing.

All 1,320 mocked comparisons matched, including non-finite limits, missing
bodies, lone surrogates, malformed JSON and contradictory headers.
A synthetic credential in a JSON object was absent from shared memory.
Median object parsing was 7.14 → 7.00 µs and response reading was
4.09 → 4.05 µs (13 alternating batches of 250). The build had zero
imports. Blood check and lint, 1,653 native tests, 13 Bun tests, 27 Workers
tests, typecheck and quality passed.

### Live objective spending checks

The live authority portal sends the daily cap, admitted and requested
amounts, date equality and reconciliation status to Blood. A zero-cost
recovery skips both Settings calls. A paid request checks the daily cap
with the existing objective budget tolerance. Missing usage, a stale
date or unreconciled history blocks paid work even when the cap is zero.
An earlier denial keeps its reason and fingerprint. This advisory check
does not replace the atomic reservation at admission.

The host reads pinned starts, authenticates the branch, looks up the
owner and delegation, and performs both Settings reads. The previous
Zod checks and the new gates matched in 15,100 comparisons. Median local
validation was 0.37 → 0.19 µs (13 alternating batches of 5,000, excluding
Settings I/O). The zero-import build passed 1,654 Blood tests, 40 Bun
tests, seven Workers tests, typecheck and quality with no baseline growth.

### Objective integration

`review_objective_integration` in `blood/backend/objective_integration.blood`
validates nonzero Git IDs and lowercase SHA-256 digests with the repository
and branch validators. It checks the full history (one to four observations,
up to sixteen findings each) before checker drift, then compares the newest
candidate. Each check yields ordered consumer and integration receipts for
`assess_objective_evidence_value`. Only accepted checks without findings
replace earlier contradictions on unchanged bytes.

`src/blood/api-objective-integration.ts` keeps Zod's ordered reads of known
properties, including inherited fields, and parses checks even after a bad
candidate. Getter exceptions propagate. The JSON input is `null` for malformed
shapes or `{current, checks}` with each check projected to `{candidate,
consumerInputSHA256, accepted, findings}`. Only the finding count crosses
the boundary. A fifth check signals overflow. Early decisions omit `cause`;
assessed results own it even when null. A missing integration output returns
the error string `objective_missing_integration`, thrown by the portal.

Against a9684c74, 1,138 local comparisons matched on deep equality and JSON
order, including malformed values and all four-check combinations of five
receipt variants. Bun 1.4.4 median µs/call over five 500-call batches after
100 warmups, including the Wasm boundary: one pass 38.99 → 7.15; four
alternating contradictory and failed checks 64.74 → 17.52; empty history
5.35 → 2.01.

### Objective claim and recovery

Blood checks both stored claims before selecting the next action. The host
authorizes and reads inside each transaction, submits only after committing
an uncertain claim, and rechecks authorization and claim identity after a
branch lookup. Cancellation blocks submissions and review while preserving
recovery. The host reconstructs the nested Zod error for malformed receipts.

All 1,246 comparisons against the previous implementation matched, including
transaction traces, changed claims and conflicting receipts. Median time
over 11 alternating batches of 500 mocked calls increased from 4.38 to
7.82 µs for queueing and 1.93 to 6.76 µs for review. Checking the field
count alongside required fields reduced the first implementation's overhead.
Verification passed 1,658 Blood tests, 101 objective Bun tests, five Workers
tests, typecheck and the quality gates without baseline growth.

### Harness feedback configuration

`blood/backend/harness_feedback_config.blood` checks repository slug syntax
before the workspace selection parser, classifies work and reporter keys,
matches comma-separated reporters with JavaScript trimming, and decides
verification, tool and supervisor eligibility, missing names and opt-in reason.
`src/blood/wasm-feedback-config.ts` declares the dedicated ABI.

`src/harness-feedback-config.ts` reads individual bindings in order, including
repeat reads for unavailable preflight and all five collision peers after a
valid token shape. Only length, alphabet validity, collision and presence flags
describe credentials to Blood. The host keeps credential values, WHATWG URL
parsing (passing HTTPS and canonical-root flags), malformed binding coercion
and exceptions, and assembly of the returned objects and startup environment.
Supervisor reporting can work without an origin.

Against 783041d6, 22,176 local comparisons across all six exports matched
return values, field access order and thrown error names/messages. Bun 1.4.4
median µs/call over five 3,000-call batches after one warmup batch, including
Wasm: enabled runtime 3.20 → 3.76, unlisted preflight 6.34 → 7.51, valid
report token 0.037 → 0.066.

### Workspace and branch credential lifetime

The branch portal passes a representative alphabet and collision facts.
Workspace status plans use an empty header value and the host restores the
key. Unescaped JSON with an identifier-shaped key uses an unused marker for
echoes, so Blood retains control of normalized field and value redaction.
For ambiguous or escaped JSON and form submission, the host instantiates
the same compiled module with private memory and wipes all pages in a
finally block. This limits Wasm retention; JavaScript strings remain subject
to garbage collection. Submission gates receive only the turn and origin
alongside the hash. Link issuance and rendering restore the capability on
the host.

Nine pre-fix memory regressions now pass. Additional coverage checks grown
memory on refusal and exceptions. All 4,686 comparisons with the original
exports matched. Medians for branch parsing rose from 0.61 to 1.30 µs;
ordinary status redaction measured 4.92 → 4.96 µs (nine alternating
batches of 2,000 and 30 respectively). Private instantiation cost about
2.23 ms per small response locally, so the common status path avoids it.
All 17 control-auth Bun tests and seven workspace access Workers tests passed.

### Harness feedback routes

`harness_feedback_routes.blood` decides method, JSON media type, webhook
dispatch, verification readiness, authorization and event outcomes, replay,
conversation key and working branch, lookup disposition, selection failure
and registration. It shares the GitHub webhook media parser and feedback
work key formatter. `src/blood/wasm-harness-feedback-routes.ts` declares
the ABI. Only length, presence and verification results represent secrets.
The host uses `node:crypto` timing-safe comparison for the full bearer
header because the shared control-auth helper copies tokens into Wasm.

`src/harness-feedback-routes.ts` keeps report authorization before rate
limiting and body reads. It checks signature syntax before reading the
webhook, verifies raw bytes before event filtering and decodes JSON only for
issues. It returns prior responses except 404, cancels that body before
GitHub lookup, cancels successful workspace selection before admission or
deferral, and schedules registration only for successful queue responses.
Payloads, signatures, GitHub credentials and retry details stay in the host.

Against `86f55944`, 220 local fixture comparisons matched status, headers,
body consumption, binding reads, fetch arguments, cancellation and scheduling
order. Bun 1.4.4 median µs/call across five 3,000-call batches after one
warmup batch (reused requests, including Wasm): wrong method 0.49 → 0.49,
missing media type 0.20 → 0.39, disabled report 0.42 → 0.95.

### Public message ingress

Blood now selects browser grant handling, validation errors, replay recording
and forwarding constants. Public messages reject null delivery while the
internal pipeline defaults it to queue. Both share the delivery and key
validators. The host reads HTTP bodies, forwards original fields in order
and records the conversation only after validation.

All 2,520 mocked HTTP traces matched. Scalar inputs reduced the first
implementation's cost. In nine alternating batches of 300 requests, accepted
messages took 11.93 → 16.04 µs and bad users 7.09 → 7.83 µs. The route
passed 33 Workers tests, 26 message Bun tests, 1,664 Blood tests, typecheck
and quality without baseline growth.

### Linux Stow release candidate and upstream status

On December 26, 2026, [Stow RC4](https://github.com/chester-hill-solutions/stow-s3/releases/tag/0.5.0-rc.4)
passed a Linux ARM64 smoke test (glibc 2.41, Bun 1.4.5, unprivileged UID
1001, no external network, disposable tmpfs). The archive matched the
published SHA-256 sums; the executable digest was
`3006bfe8d5a4ee9647242412ef968b1b96fe6419e13fccb39a3f80810bc595fe`.
Aboiteau parsed identity and readiness, verified a signed executable-file
import across restart and secret rotation, accepted a retry and refused a
conflicting root. Both servers exited cleanly. This only qualifies fresh
data on ARM64. Keep 0.4.4 pinned: [Stow #210](https://github.com/chester-hill-solutions/stow-s3/issues/210)
documents incompatible stores and checkpoints.

[CHS #394](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/394)
merged at `4556c85d`; the pinned credential broker sources and license match
that merge. [CHS #371](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/371)
remained open with eight passing checks.

### Harness feedback GitHub issues

`harness_feedback_github.blood` sets issue limits, request headers, deadlines
and formatting constants. It checks the marker digest, repository, link and
label facts, compares live issue identity, classifies writes and receipts,
and selects retry conditions and delays. The dedicated ABI is
`src/blood/wasm-feedback-github.ts`.

`src/harness-feedback-github.ts` keeps Zod parsing and stripping, JS string
comparisons and formatting, Web Crypto, authorization, fetch and bounded
reads. Only the candidate digest, digest bytes and scalar facts cross into
Wasm. Failed responses are cancelled before classification completes.
Transient failures read only Retry-After; reset and clock reads require
an exhausted rate limit. Malformed reset values retain the 60 s fallback.

Against `2211f43d`, 2,283 offline comparisons matched results, exceptions,
request fields, cancellation and header reads. Bun 1.4.4 median µs/call
over five alternating 2,000-call batches after warmup (including Wasm):
valid approval 1.67 → 2.16, mocked 403 lookup 1.74 → 1.99, mocked 403
creation 2.92 → 2.84.

### Auth provider dispatch and public permission replies

The Worker route table distinguishes Slack path segments from email fallback.
Permission forwarding uses the control plane's supported decisions and
500-unit feedback limit. The adapter supplies the original UTF-16 length
and keeps note text off the ABI. The HTTP route validates the request ID
before reading the body and records only accepted requests.

All 405 path and permission comparisons matched. Median validation rose
from 0.035 to 0.254 µs over eleven alternating batches of 5,000. Checks
passed for 1,668 Blood tests, 68 Workers tests, typecheck and quality.

### Repository broker calls

`repository_call_plan` takes only an output buffer. The dedicated typed
portal caches the admission and receipt guards, phase transitions and
ordered recovery rules. It reuses the broker's lazy guard runner and
the authority's call limit. IDs, digests, credentials, holds, charges,
receipts, clocks and storage operations stay in the host.

The transaction appends `reserving` before Settings reserves. Dispatch
and recovery both require that exact last ID and phase: dispatch moves to
`uncertain`, recovery to `settling` for release. Settlement records the
charge before calling Settings and marks `settled` only after success.
Only a cleared hold and matching operator receipt allow `uncertain` to
become `reconciled`. That terminal state still blocks new admissions.

Against `39f2020b`, 896 synthetic Bun cases matched results, errors,
stored state and ordered effects across all five functions, including
injected failures. Deferred reservations also matched both winners of
the dispatch/recovery race. Median µs per successful mock call (original
→ port, four warmups then 21 alternating batches of 1,000): begin 0.90
→ 1.05, settle 1.05 → 1.18, recover with receipt 2.17 → 2.34.
Zero-import Wasm: 18,446,086 bytes, SHA-256
`e670ebefa03ae07a950159a9f009eba87df484211f253cdd6773bdc2a62012ae`.

### Settings operator source inventory (2026-12-26)

`settings_source_key` decodes the JSON tuple after the storage prefix, checks
shape before ownership and applies reconciliation's `bounded_text` only to
local IDs. Its result is empty for malformed keys, `-` for foreign keys or
`+` followed by the local ID. The prefix protects leading BOMs. Potential
unpaired surrogates use JS JSON decoding and quoted owners/sessions for exact
comparison, retaining the original source ID after validation.

The adapter reads `settings_source_plan` once for field order, allowed source
kinds and blockers. Scalar exports use the ledger's `sul_stored_date_text`
and `sul_valid_amount_number` and reconciliation's bounded ID check. Non-number
amounts cross as NaN. All three amount getters run before validation. Reference
presence and value checks read separately, including a third source-kind read
if the first comparison fails. Projection re-reads required fields and tests
each optional field before reading its value again. Original JS values retain
signed zero and lone surrogates. After locale sorting, the existing Settings
positive-usage predicate short-circuits over the projected sources. Storage,
credentials and unrelated metadata remain on the host.

Against the extracted `fd06b4d5` parser, inventory loop and positive check,
7,145 data cases matched by deep equality and serialized order (6,859
owner/ID/target permutations, 13 key syntax cases and 273 field mutations).
Another 385 cases varied the first through fifth read of each of seven fields
across eleven replacements including throws; results, errors and getter traces
matched. `tests/settings-sources.test.ts` pins changing values, unreachable
reads and throws at all 21 positions of a fully populated operator row.
Native tests: `blood test -k settings_sources --engine native` and
`blood test -k settings_usage_ledger --engine native` in `blood/backend`.

Local Bun 1.4.4, 100 distinct IDs per in-memory Map with all references
present, 20 warmups and 100 samples, milliseconds per inventory (median / p95):

| Scope | Original `fd06b4d5` | Staged `204d6978` | Scalar |
| --- | ---: | ---: | ---: |
| Local | 0.073 / 0.123 | 0.968 / 1.188 | 0.089 / 0.117 |
| Foreign | 0.0088 / 0.011 | 0.1135 / 0.124 | 0.032 / 0.038 |

The scalar path removes repeated whole-row JSON encoding and decoding. Both
paths still pay for Wasm key classification. Timings exclude storage and
network I/O.

### Settings current budget and container leases (2026-12-26)

`settings_budget.blood` selects entries using the existing reservation key
parser. The day scan excludes legacy keys before the host reads `reserved`.
The second scan collects only legacy holds. Modern reservations continue that
same running sum, preserving rounding. Scalar `f64` calls reuse the ledger's
finite, nonnegative validation and reservation positive-amount check. The host
reads cost presence, validity and contribution separately and fetches the
budget after all three scans. Blood computes admitted and remaining USD and
returns distinct blockers in lexical order. A negative remaining sentinel
means no limit. Overflow stays on the numeric ABI until response encoding.

`leases.blood` shares expiry and cap checks with `decide_container_lease` and
applies the duration default and bounds. Settings still samples time before
listing leases, awaits each expired deletion in order, then takes the second
timestamp for admission. The host retains request coercion, native errors,
storage, response construction and transactions. Malformed stored costs use
the existing JSON amount helper. Malformed budget and expiry values retain
JS comparison and arithmetic semantics, including mixed BigInt errors.

Differential against the extracted `4cfaafee` methods: 3,696 budget combinations,
484 getter mutation/throw cases, 10,000 seeded nonnegative binary64 bit patterns
and 682 lease cases matched (values, property order, read traces and errors).
`tests/settings-budget.test.ts` covers skipped entries, changing getters,
rounding, overflow, native exceptions, expiry and TTL limits. Native filters:
`settings_budget`, `settings_reservations`, `decideContainerLease`.

Bun 1.4.4 in-memory benchmark, 100 day rows, those same rows plus 25 legacy
holds in the all-usage scan, and 25 reservations: median / p95 **0.034 / 0.049 ms**
versus **0.163 / 0.210 ms** previously (20 warmups, 100 samples). For 100
expiry comparisons, median / p95 was 0.25 / 0.81 µs versus 0.36 / 0.76 µs
(500 warmups, 1,000 samples of 20 scans with one limits calculation per sample).
These timings exclude storage and HTTP.

### Settings retention and OAuth expiry (2026-12-26)

`settings_retention.blood` supplies the ordered daily scans (`metric:`,
`alert:`, `alertMark:`, `usage:`) and computes the cutoff from
`SETTINGS_USAGE_RETENTION_DAYS_BLOOD`. The host constructs the UTC date with
`Date.toISOString()` so native range errors propagate. Only the ten-character
date slice of a daily key reaches Blood. `valid_reservation_date_text` checks
syntax; even impossible dates can expire. An old usage row is retained when
`reserved === true`. Consecutive matching day slices reuse a classification,
while every eligible row gets its own reserved check.

Source dates use `sul_stored_date_text` for calendar validity. Invalid dates
suppress the second read. Valid dates trigger a comparison read even at the
cutoff. A changing getter keeps JS relational coercion. The host awaits each
delete in list order, counts completed deletions, and calls the existing
conversation registry cleanup before listing OAuth entries.

OAuth issuance uses the clock to compute a ten-minute deadline. Only relative
lifetime is passed to the expiry predicate; OAuth keys, state strings and
stored values stay on the host. Positive lifetime permits consumption,
negative lifetime permits pruning, and equality permits neither. Consumption
deletes before validation and skips the clock for nonnumeric entries.

Compared with `3556cc32`, 15,600 pruning combinations, 24 injected stop
positions and 174 deadline/expiry cases matched, including list, getter and
delete traces, native errors and removal counts. For a Bun 1.4.4 in-memory
benchmark, each of six scans returned 100 rows. The registry helper returned
three and async deletes were stubbed. Both versions reported 286 removals.
Across two runs (20 warmups then 100 samples each), median / p95 milliseconds
were 0.064 / 0.118 and 0.096 / 0.363 previously, 0.041 / 0.072 and
0.071 / 0.086 after migration. These timings exclude storage I/O.

### Slack control history and event deduplication

`state_events.blood` shares `img_benign_command` and the image and workspace
repository validators' ID, kind, window and timestamp rules. The dedicated
`src/blood/state-events.ts` ABI takes scalar facts, bounded vocabulary and
ID chunks of at most 256 UTF-16 units. Only ASCII controls are checked on
encoded chunks. Original JS strings govern length, membership and equality,
so lone surrogates remain distinct from U+FFFD. Only recognized commands
and field lists are cached.

`src/state-events.ts` observes live properties in short-circuit order,
including repeated getter reads, enumerable undefined keys and sparse
`every`. The store owns clocks, UTC buckets, workspace intake writes,
serialization, coercion and state updates. Neither conversation snapshots
nor credentials are serialized. Blood decides whether to reject a claim,
request provenance or append it, protects unproven rows on benign marks,
and blocks finite timestamps for ages in [0, 86,400,000) ms.

Against `5bba14a5`, 7,380 synthetic Bun cases matched results, stored
values, ordered getter/clock/storage traces and errors (excluding Bun's
embedded source excerpts), including changing accessors, injected failures,
malformed records and TTL edges. Zero-import Wasm: 18,451,085 bytes,
SHA-256 `6d91f51f50b842399599bcb581c2e86e224d257a987b6e93d16b7e665d611ac4`.
Median µs per history check (original → port; four warmups, 21 alternating
batches): one row 0.33 → 0.77 (10,000 calls/batch), 200 rows 55.30 → 98.81
(100 calls/batch). The extra per-row Wasm calls preserve lazy reads.

### Conversation request dispatch

`conversation_route` returns ordered effects or an HTTP reply descriptor for
`Conversation.fetch` and `onRequest`. Only the stage, pathname, method and
boolean probe results enter this ABI. The Worker keeps identities, headers,
query values, Slack content, operator payloads, credentials, storage and
debug data local. Existing recovery and reconciliation parsers retain their
own contracts. `api-conversation-route.ts` freezes the four input-free plans
once per isolate.

Identity checks precede provider routing or protected dispatch. A synchronous
decline advances the plan; a promise owns the route. The passive read is the
exception: an empty result triggers legacy alarm migration before lifecycle
dispatch. Method probes remain separate, including the second method read
for operator POSTs. Only protected dispatch translates repository conflicts
and pending idle closes. Slack checks workspace cleanup before provider repair;
notice delivery remains best effort.

Against `a201daab`, 7,797 synthetic Bun cases across 48 paths matched status,
content type, body, errors and recorded effect order. Cases included changing
method and plan-ID getters, malformed JSON, injected failures and rejected
promises. With mocked collaborators, median µs per call (four warmups, 21
alternating batches of 5,000; original → port) were 1.03 → 2.07 for passive
workspace profile, 3.18 → 6.00 for lifecycle fallback, 2.70 → 3.55 for
health and 2.50 → 3.89 for upgrade preview. These measure local dispatch
overhead, excluding real storage and network latency.

Zero-import Wasm: 18,468,792 bytes, SHA-256
`ddb0aa87db27cc0505068a3846d58775322882c921addad42f4d52a6817fd0dc`.

### Worker ingress and operator forwarding

Blood supplies an ordered dispatch table. The host checks exact paths before
prefixes and keeps webhook credentials out of the routing ABI. Ticket intake
takes precedence over the GitHub wildcard. Operator previews leave the
conversation registry untouched. Cutover and upgrade share the conversation
plan validator: cutover accepts extra keys and forwards just the plan ID,
while upgrade rejects extra keys. Recovery retains its separate projection.

Against `34c96784`, 2,574 routing and validation comparisons and 2,112 mocked
HTTP traces matched. The traces cover six methods, 22 paths, eight bodies and
two upstream statuses. Median top-level classification across eleven alternating
batches rose from 0.038 to 0.069 µs. This excludes HTTP and storage work.

The combined build passed 1,687 Blood tests, 51 focused Bun tests and 117
focused Workers tests across nine files after retry. The 3 MiB framed-source
case timed out during concurrent checks; isolated with the original five-second
limit, it took 1.947 seconds. Typecheck, Blood lint and quality checks passed.
The lint ratchet also captured earlier improvements in Slack interaction
handling and the preflight test fixture. The 40-token duplication limit fell
from 37 to 32 clones and from 309 to 272 duplicated lines.

### Settings reservation cancellation and usage cutover

Blood supplies ordered preview guards, replay fields, opening amounts, conflict
messages and cancellation effects. Settings reads the original records lazily
inside the storage transaction. A prior retirement bypasses preview, and a
matching receipt returns unchanged. Cancellation validates ownership before
counting holds and deletes a released hold before writing its retirement.
Cutover copies each unsourced opening in row order, preserves stored metadata
and writes the receipt last. IDs and amounts stay in JavaScript so lone UTF-16
surrogates, signed zero and full-precision sequence numbers survive comparisons
and projection.

Against `f8740690`, 4,971 mocked transaction traces matched across both methods,
including getter reads, injected failures, clock calls, storage operations and
response bodies. In 21 alternating batches of 5,000 successful calls, median
cancellation time went from 6.75 to 6.90 µs and four-row cutover from 18.86 to
8.33 µs. These local timings include fixture creation and response consumption;
concurrent load varied, so they do not establish a production speedup.
The zero-import Wasm build grew by 2,973 bytes to 19,425,137 bytes.

### Worker readiness and API resources

Blood specifies the checks required for readiness, redacted details, response
statuses and cache headers. The Worker observes vault availability twice and
probes checkpoint storage, Settings and identity in order. GitHub remains
optional. Only the static policy crosses the readiness ABI. The same route
portal selects administrative resources, operator and interaction refusals,
Settings forwarding and conversation key errors.

Compared with `f8740690`, 8,192 mocked health traces and 360 resource requests
matched, including changing vault getters, unavailable bindings and trace IDs.
Median time per mocked health request rose from 3.68 to 4.99 µs over thirteen
alternating batches of 1,000 including fixture creation and response reads.
The locally built module passed 11 native tests, 3 Bun tests, 37 Workers tests,
typecheck and quality. Explicit integer inputs at the cancellation ABI removed
a Blood lint advisory without changing the compiled bytes. Blood lint is clean.

### Conversation budget hold transitions

Blood decides whether to reuse a proposal, acknowledge a repeated date,
write a change or refuse it. The scalar step interface asks for one observation
at a time. Dispatch checks truthiness before asking for a queue ID. Denial
and cancellation require literal false; operator reconciliation requires
literal true. Release compares only the ID and origin day.

ConversationStore still serializes the read, decision and write. The host
compares original JavaScript values, keeps markers and proposals by reference,
and spreads records only on writes. Cancellation reads phase again after the
spread so an absent phase stays absent. Successful dispatch uses the existing
turn helper, including its clock and queue updates.

Against `f8740690`, 5,653 transaction callback traces matched across the seven
methods, including injected getter failures, missing and malformed flags,
queue heads, phase changes, property ownership and reference identity.
Another 735 traces compared paired concurrent operations with storage faults
at each read or write, including recovery on the next transaction.
The zero-import module grew by 619 bytes to 19,422,783 bytes (SHA-256
`e2557db90b26128b43cddf7449adfad2c11fa85620c61770e5f2bbeeee102277`).

Median process CPU time per call in Bun, in µs (original → port): reuse
0.374 → 0.470, repeated date 0.592 → 0.816, dispatch 10.636 → 10.928,
release 0.802 → 1.107, reconciliation 0.874 → 1.690, denial 0.868 → 1.343,
cancellation 0.805 → 1.454. Each path used the serialized store with a
fixed in-memory snapshot, no-op writes and a fixed clock. Five warmups
preceded 15 alternating batches of 2,000. Concurrent host load made wall
time noisy; these numbers exclude real storage latency.

Three focused native Blood tests, 45 Bun tests and 60 Workers tests across
nine Workers files passed. Workers ran with `--maxWorkers=1`.

### Conversation permission snapshots and delivery

`state_permission_step` accepts a fact number and a boolean. Blood chooses
whether to skip (0), apply or reuse (1), or request another observation.
The entry facts are empty batch (2), current snapshot (3), current delivery
session (7), pending owner (8) and scoped clear (10). Request and session
IDs, notification objects and patches stay in JavaScript. No private bytes
enter the reusable Wasm memory.

`ConversationStore` keeps its serialized read and write boundary. Empty
batches skip storage. Snapshot comparison checks counts before `every`,
which skips holes and visits duplicates. Rebuilding still uses two native
`map`/`Object.fromEntries` passes: a hole can throw before any notice is
read. The scan reads pending ownership first; rebuild and delivery capture
the notice first. Matching rows keep their identity. A scoped clear checks
ownership before rereading pending presence.

Against `bbce383b`, 4,186 Bun traces matched results, exceptions, observed
reads and writes, stored output and reference reuse. These include failures
injected at each observed step, sparse and duplicate requests, lone
surrogates, and inherited property names. The zero-import Wasm grew by
430 bytes to 19,428,863 bytes (SHA-256
`a3180660126539b58e615931f9b8c91e564774aae0ee31f0130f390e67846f94`).

Median Bun process CPU time in µs per serialized call, before → after:
unchanged sync 0.624 → 1.361, rebuild 0.904 → 1.520, remember 0.701 → 1.023,
clear 0.775 → 1.215, update 0.687 → 0.894. Five warmups preceded 15
alternating batches of 2,000 per version with a fixed one-row snapshot
and no-op writes. These measurements exclude real storage latency.
