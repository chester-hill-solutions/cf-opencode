# Stow, browser supervision, channels and brokers

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](identity.md) · [Next](objectives.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 7062–7634.
Results and references to “current” apply to the revisions described below.

- [Stow workspace identity and readiness](#stow-workspace-identity-and-readiness)
- [Browser attachment supervision](#browser-attachment-supervision)
- [Stow Blood compatibility on macOS arm64](#stow-blood-compatibility-on-macos-arm64)
- [Provider channel keys](#provider-channel-keys)
- [Browser environment projection](#browser-environment-projection)
- [Browser host](#browser-host)
- [Tenancy administration](#tenancy-administration)
- [Browser tunnel supervision](#browser-tunnel-supervision)
- [Provider channel jobs](#provider-channel-jobs)
- [Provider channel broker](#provider-channel-broker)
- [Provider channel routes and errors](#provider-channel-routes-and-errors)
- [Broker egress](#broker-egress)
- [Provider agent](#provider-agent)
- [MCP connector](#mcp-connector)
- [Credential broker operations](#credential-broker-operations)
- [Branch MCP](#branch-mcp)
- [Repository broker](#repository-broker)
- [Webhook credentials and shared identifiers](#webhook-credentials-and-shared-identifiers)
- [Runtime quiescence](#runtime-quiescence)
- [Device grant and provider credential custody (2026-12-25)](#device-grant-and-provider-credential-custody-2026-12-25)
- [Provider egress (2026-12-25)](#provider-egress-2026-12-25)
- [Repository broker authority](#repository-broker-authority)
- [Controller startup and upstream status](#controller-startup-and-upstream-status)
- [Credential isolation in request plans](#credential-isolation-in-request-plans)
- [Provider configuration and operator GitHub onboarding](#provider-configuration-and-operator-github-onboarding)

## Migration notes

### Stow workspace identity and readiness

`blood/backend/stow_workspace.blood` exposes `stow_workspace_id` and
`stow_workspace_endpoint` as UTF-8 byte slices returning booleans through
`src/blood/api-base.ts`. IDs use the shared ASCII word check with an
alphanumeric first byte and a 128-byte limit. Readiness accepts literal
HTTP loopback authorities, including bracketed IPv6, with one to five decimal
port digits (1–65535) and at most one trailing slash. Explicit default ports
and leading zeroes retain their spelling.

`stow-workspace.ts` bounds strings before encoding. It keeps path resolution,
strict equality against the expected identity, ordered property reads,
credential checks, `WorkspaceContractError` and frozen field projection.
Only the ID and endpoint cross the ABI. The host never serializes the input
object or copies region, access key or secret fields into Wasm scratch memory.
The controller image and isolated Stow verifiers load the committed binary
at `/app/blood/backend/aboiteau_backend.wasm` or the equivalent repo-relative
path. `tests/control-preflight.test.ts` stages the controller from Dockerfile
COPY instructions and boots it under Bun with automatic installation disabled.

Against `cc6ec51d`, 2,480 synthetic Bun comparisons matched for results,
field order, frozen state, errors and property access traces. Cases included
all byte values in ID and endpoint positions, length limits, malformed field
types and loopback variants. Median warm time per valid identity/readiness
pair across 11 alternating batches of 10,000: 0.54 µs original, 0.82 µs
with Blood (local microbenchmark, no I/O). Wasm: 18,344,893 bytes, zero
imports, SHA-256 `9a0f5f78b04e1fc8e2839fda83b99b1ecaa33bbd0a7448cdbc61be12b6644978`.

### Browser attachment supervision

`blood/backend/browser_attachment.blood` returns ordered executable,
support-directory, token-file and discovery checks plus MCP command flags.
`src/blood/api-browser-attachment.ts` reads and freezes these plans once.
The controller and plugin use the existing packaged Wasm. The host executes
checks in order, stopping at the first error. Lexical containment precedes
`lstat`; canonical containment follows socket and symlink checks. A remap
requires the exact advertised PID mount and an absent original socket.

Scalar exports select startup, mode and transport, validate ports, permission
bits, PIDs and containment, and decide retry timing. The host retains strict
environment comparisons, JS trimming, last-colon splitting, `Number` coercion,
whitespace detection, JSON parsing, native errors, filesystem and clock calls.
Only numbers and booleans go into Wasm. Paths, addresses, profiles, credential
values, discovery documents and environment objects stay on the host. The
plugin command skips enablement and mode checks as before.

Against `b8669f58`, 9,579 synthetic Bun comparisons matched results, frozen
state, errors and property/filesystem traces. Eight mocked retry scenarios
also matched, including NaN and infinite deadlines. Median warm time per
mocked TCP configuration and discovery pair across 11 alternating batches
of 10,000: 4.14 µs original, 7.09 µs with Blood. No live browser connections.
Zero-import Wasm: 18,346,838 bytes, SHA-256
`503ab10236db7032d78f1289953a71ea8f8e2b887c8c1546de6e36490ddac849`.

### Stow Blood compatibility on macOS arm64

The local `stow-blood` executable (SHA-256
`a1095b3c259599c622862c976781166c0f7f66d8afeeeda37211ab67beebdcf2`)
passed Aboiteau's workspace and signed import checks at `b8669f58`.
The Stow checkout was at `5738bfb9` ([PR #208](https://github.com/chester-hill-solutions/stow-s3/pull/208)).
The executable was already present; the digest identifies the binary tested.

One empty-directory prepare and two `workspace serve --ready-fd 3`
starts used the same workspace and registry. The Aboiteau parsers accepted
both readiness records. The second start issued a different secret. The
signed import adapter read the same revision, executable mode and four
binary bytes after restart. Retrying the same candidate returned `committed`;
creating a competing root returned `conflict` and left the head unchanged.
Both servers exited with status 0 after SIGTERM.

This local process test covers neither Linux image architecture nor cold
restore from R2. The Dockerfile retains the published Stow 0.4.4 pins.

The frozen native-storage matrix uses a different, older image and runs a
single JS argument. Its build substitutes only the two v1 field validators
inside the Stow parser. The build rejects extra assets; qualification tests
compare the frozen predicates with the live Blood exports. This preserves
the historical image and avoids embedding a full Wasm binary in argv.

### Provider channel keys

`src/provider-channel/keys.ts` calls `provider_keys_modes` and `provider_keys_plan`
through `src/blood/api-provider-keys.ts`. The plan checks management headers and
method before the owner lookup, then checks snapshot eligibility before selecting
a credential. The store prunes replaced owners and expired keys before routing
checks or management. A mutation checks shape and bounds, revision (and revoke
target), capability, model availability and capacity in that order.

The host owns Zod shape, UUID and Unicode checks, bearer and credential syntax,
owner and constant-time hash comparisons, alias construction, randomness, clocks,
storage, and HTTP serialization. Only facts such as lengths, counts, timestamps,
mode and equality flags enter Blood. The access plan runs before reading the
admission clock. Older windows reset, future windows remain intact, and replays
succeed without a write even at capacity. Only new admissions persist. Provider
errors use the existing `providerError` envelope; management errors stay private.

### Browser environment projection

The attachment portal chooses disabled, OpenCode or container scope, decides
when the tunnel needs the default bridge path and gates plugin activation.
`src/browser-mcp.ts` retains the exported name tuples, ordered reads and
local value copies. No token, path or hostname enters Wasm.

An isolated Wasm comparison exercised all 4,096 field-presence combinations
for three functions. All 12,288 results and read traces matched. Seven
50,000-call rounds measured median container projection at 0.17 → 0.19 µs.

### Browser host

`src/browser-host.ts` reads the `browser_host_launch` defaults, container name
prefix, ordered identity flags and Docker templates once. The host substitutes
slots in a single pass, preserving literal braces and dollar signs. Stop and
status calls append the supplied container name to fresh argument arrays.

`browser_host_error` checks one field at a time so a refusal precedes the next
getter, path operation or URL parse. The numeric argument carries an integer,
a UTF-16 length or the presence of extra URL components. The flag carries the
corresponding host fact (integer, path check, user agent check or absence of
credentials). The existing `printable` export runs after the length check.
Only the protocol and flags cross for URLs. The host normalizes origins, echoes
the original origin on refusal and retains the original proxy on success.
Proxy errors omit its value. Node path operations, native exceptions, shallow
freezing, Docker execution and discovery stay on the host.

### Tenancy administration

`src/tenancy-admin.ts` asks `tenancy_admin_step` for the route scope before
authorization. Only authorized calls with a database proceed to detail routing.
The literal browser grant precedes tenant decoding. Channel routes check path
shape and method before validating the decoded agent ID. Budget writes check
membership and Settings availability before consuming the body.

`src/blood/api-tenancy-admin.ts` exposes the staged decisions and caches
`tenancy_admin_layout`: ordered public columns, optional-field omission,
agent replay comparisons and error responses. The host applies these plans
to original values, preserving null Slack teams, UTF-16 strings and numeric
precision. Slack IDs reuse the tenant alphabet. Tenant creation also checks
the existing default-agent derivation. Secret validation sends only allowlist
membership and UTF-16 length. Passwords, bearer and reset tokens, vault values,
raw bodies, SQL, Settings calls, Better Auth, clocks, logs and exception handling
stay on the host.

### Browser tunnel supervision

`blood/backend/browser_tunnel.blood` selects the environment action, validates
the DNS name, port and credential facts, and supplies command defaults and
ordered effects through `src/blood/api-browser-tunnel.ts`. DNS labels share
the Internet policy predicate. Tunnel suffixes must be alphabetic and at
least two letters; internal suffixes are allowed. The command keeps the
original case. Only the hostname, flags and counts enter Wasm. The host
measures UTF-8 token bytes and UTF-16 Access lengths and scans for C0 and
DEL locally. Calling the shared `printable` export would copy credentials
into Wasm memory.

The host writes the token, chmods it to `0600`, then spawns before reading
the clock. The attachment retry predicate checks the deadline before each
probe, preserving unordered comparisons. A failed probe waits the full
100 ms. Timeout kills before throwing. A rejected probe propagates directly.
Files, sockets, child handles, native exceptions and all credentials stay
on the host. The existing controller image includes the portal and Wasm.

Against `750525df`, 2,918 synthetic spec/environment comparisons and 32
mocked lifecycle traces matched, including probe and kill exceptions.
Median warm spec time with paired Access credentials across 11 alternating
batches of 10,000 was 0.31 µs for both versions (Bun, no I/O). No live
tunnels. Zero-import Wasm: 18,349,543 bytes, SHA-256
`dcaca153ee9fe4ef3cd8c1875d00d177b52c1347daef7058d15ea9e06c21d863`.

### Provider channel jobs

`channel_jobs.blood` returns ordered effects through `channel_job_plan` and
`src/blood/api-channel-jobs.ts`. Inputs are lifecycle tags, elapsed time and
predicates such as grant ownership, digest conflict and report presence.
`src/provider-channel/jobs.ts` retains the objects behind those predicates:
credentials, hashes, prompts, upstream bodies, results, charges and holds.
It runs the effects, reads clocks, constructs responses, handles native
exceptions and writes each job and its alarm in one storage transaction.

The watchdog precedes advancement. Agent replay uses the original execution
identity and retains input until turn acceptance. A model dispatch first
persists the hold and drops the input. A reported charge or rejection is
checkpointed before settlement, which precedes the final cancellation read.
Recovery can settle that checkpoint without dispatching again. Unconfirmed
usage retains the reservation. Cleanup arms a bounded retry before attempting
to delete the workspace.

Against `0b270b82`, 1,012 synthetic command and alarm traces matched, including
ordered mock calls, persisted fields, replies, exceptions, transaction rollback,
revocation, cancellation and settlement failures. Median warm Bun times in µs
(original → port, nine alternating batches of 500 after warmup) were 9.56 →
14.03 for a stored GET, 20.11 → 37.31 for a pending agent poll, and 39.12 →
75.41 for a reported model run. These include mock tracing and cloning, with
no live I/O. Zero-import Wasm: 18,413,210 bytes, SHA-256
`b1b0891b9910f9fa00a2b95453af4b2b472d6b12bdaaf035aaef52625dceabaf`.

### Provider channel broker

`provider_broker.blood` supplies ordered guards, proof expiry and admission
effects through `src/blood/api-provider-broker.ts`. The portal reads the plan
once. Host callbacks evaluate only the requested predicates, stopping at the
first refusal. The broker exports take only creation time, activity and
cancellation flags, the call count and the consume flag. The typed portal
converts all three named booleans to `i32` (0 or 1). Keys, identifiers,
proofs, grant and settings objects, clocks and I/O stay with the host.

`src/provider-channel/broker.ts` matches the named job before revalidating
the grant, then reads settings and checks the revision. Only then does it
reread the job alongside cancellation and the independent counter. Both
probes and consuming requests stop at eight calls. Consumption persists the
increment before returning the original proof; storage failures propagate.

Against `3a2422f3`, 600 synthetic cases matched across all four APIs, including
mock call order, replies, thrown errors and writes. Median warm Bun times in
µs (original → port, 29 alternating batches of 500 after three warmups) were
0.51 → 0.59 for eligibility, 3.23 → 3.38 for issuance, 5.48 → 5.53 for access
and 10.16 → 10.97 for consuming admission. These include mock tracing with
no live I/O. Zero-import Wasm: 18,418,389 bytes, SHA-256
`47459cd1befb59af4ffd06e2e83a40aaa9f3986e32b9bc5a9a1b67c75883f124`.

Making the admission flags explicit `i32` values produced byte-identical Wasm
to `0b968fe7` and matched all 128 scalar comparisons. A repeat against
`3a2422f3` matched 216 mock admission traces, with median consuming admission
times of 8.88 → 9.61 µs using the same batch sizes.

### Provider channel routes and errors

Blood selects the endpoint family and retained action, validates JSON media
and response IDs, classifies errors and pending states, and supplies limits,
poll intervals and refusal bodies. TypeScript retains the public route
regexp, ordered grant and response reads, request streams, private values,
clock, hashing, Settings requests, polling and serialization.

An isolated Bun harness compared 3,928 cases against `e3d4e8db`, including
ingress statuses, MIME suffixes and synthetic retained requests with
recorded Settings calls. All matched. Mock model-list calls took 0.60 →
0.80 µs median across seven rounds of 2,000, excluding real authentication.

Private key classification reuses the image and conversation Internet plans.
The broker suffix check and retained routes share one lowercase digest check.
All 4,728 synthetic key mutations and edge cases matched, including malformed
private keys that must remain isolated. Median identity lookup fell from
4.06 to 3.32 µs (seven rounds of 2,000 calls).

### Broker egress

`provider_broker_plan` includes the ordered request and completion effects
read once by `src/blood/api-provider-broker.ts`. A probe supplies the scope
for authorization. A native response from authorization or normalization
ends the sequence unchanged. Only a normalized request with upstream input
consumes an admission, generates an ID and reserves a hold. The sole new
runtime argument to Blood is a numeric reservation refusal: exactly 429
stays 429, all others become 503.

`model_settlement` shares the channel job's usage policy. The inline broker
retains the hold on unknown usage and returns 502, releases it before 502
on rejection, and settles the reported charge before creating the chat
reply. Exceptions stop execution with an empty 403, without retry or
compensating settlement. The Worker owns credentials, hashes, request and
reply contents, IDs, time, holds, storage, native exceptions and I/O.

Against `2400c44d`, 108 synthetic Bun cases matched response status, body,
pass-through identity and ordered mock arguments across both stream modes,
three inference outcomes, refusals and injected exceptions. Median warm
times in µs (original → port, 29 alternating batches of 500 after three
warmups, including tracing, no live I/O): reported 0.83 → 1.69, unknown
0.54 → 1.29, rejected 0.53 → 1.42. Zero-import Wasm: 18,423,544 bytes,
SHA-256 `cdc1ce5ac5901cd045e04dd499aadc5a74ef1ba1703cf3f2be420bc135a927a3`.

### Provider agent

`provider_agent_plan` supplies the isolated conversation prefix, dispatch
paths, delivery settings, deadlines, errors and ordered reply checks to
`src/blood/api-provider-agent.ts`. Admission reuses
`valid_workspace_access_turn_id`: `turn_` plus 36 lowercase hex digits or
dashes in any arrangement takes precedence over retry, then the original
status passes through. Only cancellation accepts a 409 as confirmation.

Observation checks identity and unknown outcome before approval, then
terminal states. Running turns alone read questions; an unscoped or matching
question requests input. Only completion without a truthy settlement reads
the transfer source. The host parses it and checks identity and size before
hashing. Blood receives bounded admission IDs, state and attention tags,
flags and HTTP status. Routing handles, raw bodies, hashes, credentials,
storage and I/O stay on the host.

Against `34136290`, 793 synthetic Bun cases matched results, errors and
ordered mock traces (target, URL, method, body, deadline, conversation
header and JSON reads). Median warm µs (original → port, 29 alternating
batches of 500 after three warmups, mocked timeouts and I/O): start
2.16 → 2.34, running with question 2.48 → 2.60, completed with digest
15.67 → 10.72, cancel conflict 2.06 → 2.16, delete 2.05 → 1.96.
Zero-import Wasm: 18,431,263 bytes, SHA-256
`f9904b669883f53ac6315bc6492169e0018345be4de120fa2d8434d9ce164db2`.

### MCP connector

`src/blood/api-mcp.ts` calls the zero-import `mcp_plan` export for the
opt-in gate, token source, authentication outcome, eight tool routes,
ordered answer fields, polling and result projection. An empty dedicated
token yields 503 even when the API token is usable. The host reads the
authorization header only after configuration succeeds. Blood receives
presence and equality flags; both secrets and the header stay in the host.

Polling uses `wait_can_return_value` before asking for a clock reading.
A ready turn wins at the deadline. Missing JSON stays raw during polling;
other successful calls default to `{ ok: true }` only for undefined.
The preview route reuses `AM_REVIEW_PREVIEW_PATH`. TypeScript retains
the SDK schemas and lazy handler, URL and ID encoding, original payloads,
JSON serialization, timers and Durable Object calls. Submission links
use the existing Work URL helper after SDK envelope validation.

`tests/mcp-policy.test.ts` compares synthetic gate outcomes and read order,
route and field layouts, and polling against the existing turn predicate.

### Credential broker operations

[CHS PR #394](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/394)
provides the method and pathname matcher. The offline package pins `f040975`
with no source changes. Wildcards span directories and cannot reuse bytes
consumed by earlier literals. Only the serialized pathname reaches the
matcher. Query strings, authorization values, bodies and vault data stay
in TypeScript. The host retains URL parsing, ordered property reads, secret
lookup, header construction, streams, timers, CHS redaction and audit IO.
Aboiteau supplies its own limits, OAuth2 refusal before operation lookup,
redirect checks, error tuples and request guards through Blood.

The isolated Wasm matcher agreed with the original TypeScript on 165,165
path/pattern pairs. All 3,481 mocked calls matched `9367e950` on outcomes,
audit fields excluding times, credential reads and fetch arguments. Median
successful calls took 11.03 → 22.27 µs in eleven batches of 500 with synthetic
credentials and local responses. Alternating implementations over 21 measured
batches of 500 after three warmups reduced the effect of load variation:
GET 6.72 → 8.21 µs, POST 6.20 → 7.99 µs, refusal 2.44 → 3.05 µs. A separate
host method shortcut slowed POST in a three-way comparison and was discarded.
The Settings adapter uses the same policy
for request sizes, refusal responses and history limits. All 261 synthetic
audit-storage traces matched, including fractional and NaN limits.

### Branch MCP

`branch_mcp_target` checks slot membership before inclusive expiry. The
host finds the first matching target and reads the clock only for a match.
`branch_mcp_check` gates receipt reads, binding checks, admission and
exact-turn operations. Only admission gives HTTP 409 a distinct refusal.
The host cancels the message body before checking admission and schedules
the settings update only after success. `list_branches` retains its original
scope-only projection.

`src/blood/api-branch-mcp.ts` caches the static protocol values from
`branch_mcp_plan`. Its decision calls pass timestamps, stage numbers,
booleans and HTTP status. SDK schemas, grant resolution, repository
parsing and comparison, Work links and I/O stay with their existing
helpers. The new calls receive no credentials, keys, orders, turn IDs,
receipts or replies.

Against `fbc5550e`, 780 synthetic Bun cases matched tool results and
ordered mock traces across all five handlers, including missing slots,
expiry boundaries, changed bindings, JSON failures and HTTP errors.
Median warm µs per handler (original → port, mocked I/O, 21 alternating
batches of 500 after three warmups): status 0.96 → 1.28, start 1.48 →
1.96, read 1.17 → 1.53, cancel 1.22 → 1.62, admission conflict 1.05 →
1.43. Zero-import Wasm: 18,435,240 bytes, SHA-256
`d2893877f0502867d758c647f98a57416cb2b403b32e3e1c617d4217c907eb35`.

### Repository broker

The existing `provider_broker_plan` export now includes the repository
guard order, image suffix pattern, startup isolation flag, label, lifetime
and proof version. The typed provider broker portal caches the plan.
Host callbacks stop on the first failed predicate, including before label
reads, clock reads and receipt comparison. The image pattern checks only
the suffix; the runtime upgrade validator imposes additional prefix rules.

The host keeps native exceptions, parallel verification, grant creation,
storage transactions, interception, inference and settlement. No session,
image, receipt, proof, credential or model payload crosses into Blood.
The broker shares the provider refusal mapping and completion plan.
Unknown outcomes leave the hold untouched. Reported calls settle before
the final authority check and serialization.

Against `78cf3f86`, 642 synthetic Bun cases matched results, errors and
ordered mock traces across the three exports, including injected getter
and I/O failures, expiry equality, malformed labels and uncertain calls.
Warm median µs per successful call (original → port, mocked I/O, three
warmups then 21 alternating batches of 1,000): prepare 0.47 → 0.61,
confirm 0.61 → 1.12, request 1.69 → 2.16. Zero-import Wasm: 18,437,952
bytes, SHA-256
`e733421c9b3a5d25f4fde498d5e32e520d6d38a56c5c9a1ebe087ee86bcdf05c`.

### Webhook credentials and shared identifiers

The review webhook and automation portals project bounded master byte counts,
signature shape and credential presence. TypeScript restores host-only reply
fields, including the old scalar decoding of isolated UTF-16 surrogates.
Runtime header assembly appends the original token on the host after Blood
selects the authorization scheme. Control comparisons still use Blood's
direct byte-slice functions. The host clears both slices in a finally block.
This clears the reusable Wasm input, with no guarantee of erasing JS strings.
The webhook and control memory regressions both failed before the changes.

Synthetic comparisons matched across 4,323 review webhook checks (including
memory checks), 6,772 automation outcomes, 4,698 conversation token cases and
5,760 control comparisons. Median warm control authorization was 0.173 →
0.197 µs and runtime header assembly 1.00 → 0.77 µs (eleven batches of
5,000 and 2,000 respectively).

Ticket ingress shares review MIME, signature shape, read deadline and
forwarding decisions. The ticket HMAC domain and 2 MiB cap are distinct.
The host signs and verifies original bytes. Browser conversation names now
share the 128-byte Stow workspace grammar; image references retain their
own punctuation and length rules. All 3,096 browser boundary cases matched.
Workspace turn suffixes, broker executions and native collectors share the
same 36-byte lowercase hex and dash predicate without UUID grouping.

All 1,024 ticket comparisons matched, including synthetic signed forwards
and failure ordering. Missing-signature rejection measured 0.71 → 0.64 µs
(13 batches of 500). Review request planning measured 3.27 → 3.49 µs
(13 batches of 1,000).

Verification and reset emails use Blood templates with an empty token slot.
The host inserts the encoded token in the final link and escapes apostrophes
in HTML. A synthetic memory regression failed before the change and passed
afterward. All 1,728 template and link comparisons matched; median verification
rendering was 6.04 → 5.28 µs (11 batches of 1,000).

### Runtime quiescence

`runtime_quiescence` checks scalar evidence after each ordered native read.
The host reads the generation, waits for idle, then reads session, context,
inbox, permissions, forms and each form detail before rechecking generation.
An invalid record stops the scan. Abort takes precedence over known evidence
errors, and unexpected failures receive a generic message.

`runtime_quiescence_timeout` uses a direct f64 argument to preserve positive
fractions and the original handling of NaN and infinities. The host uses the
returned duration for one shared abort timer. A zero result is invalid.

Blood returns a fresh `QuiescenceOut` with ordered slots and the four proof
flags. The host fills the slots with the original strings and context digest,
then uses the existing operator proof canonicalizer and Web Crypto hash.
The new portal receives no IDs, generations, context, reasoning, permission
records or form contents. Canonical context serialization stays host-side.

### Device grant and provider credential custody (2026-12-25)

`device-credentials.ts` takes a detached host JSON snapshot, preserving omitted
fields, non-finite markers, key order and lone-surrogate replacement. Renewal
and commit share per-call array indices. Blood selects the first matching
entry and evaluates expiry and device facts. The host restores that entry,
fills the JSON request's `refresh_token` field and merges rotated values
using Blood's expiry. Token validation uses nonempty string stand-ins;
organization comparisons use temporary string IDs. Catalogue matching sees
only credential and integration IDs from each credential. No recursive
field-name substitution touches ordinary metadata.

At `cedb3212` all nine synthetic memory scans failed. After projection all
nine passed, including invalid-token and key-commit paths. Run
`bun test tests/device-credentials.test.ts` for the scans and raw ABI
differential. Only use synthetic inputs: the differential and benchmark
deliberately exercise the old raw calls. These tests cover the specified
wrappers; they provide no guarantee of JavaScript heap erasure or protection
for unrelated callers, catalogue data, IDs, labels or issuer strings.

`bun bench/device-credentials.ts` on Bun 1.4.4, median of five 500-call
batches after 100 warmups, microseconds per call (raw → projected):

| Token bytes each | Renew | Apply | Token | Commit | Catalogue |
| --- | --- | --- | --- | --- | --- |
| 64 | 9.83 → 9.12 | 7.56 → 5.07 | 2.06 → 2.46 | 6.11 → 7.13 | 8.46 → 7.95 |
| 4096 | 22.84 → 17.61 | 27.20 → 18.40 | 13.14 → 9.28 | 18.62 → 14.09 | 17.54 → 15.52 |

### Provider egress (2026-12-25)

`provider_egress.blood` supplies fixed proxy configuration, grant admission,
strict expiry, request and response guards, byte limits and exact error replies.
`src/blood/api-provider-egress.ts` calls the zero-import module directly.
A scalar guard returns zero to continue or a reply code to stop. The adapter
checks scope fields in order before the envelope and again after reading and
validating the body. Declared overflow cancels the body; streamed overflow and
read failures cancel the reader before releasing its lock. On success the
content-type read precedes the 204/205 checks. On failure cancellation precedes
the final status read that distinguishes 429 from 502.

The host owns URL parsing, random bytes, Web Crypto through `sha256Hex`, constant-time
digest comparison, credential syntax, UTF-8 decoding, JSON parsing and transport.
Only numeric observations and booleans enter the new exports. The separate
review webhook MIME validator receives a bounded media type without parameters.
Tokens, digests, URL credentials, provider keys and raw payloads stay in the host.

A local comparison against `4cf24af6` matched 67 synthetic cases covering grant
errors, request and scope getters, MIME, limits, payloads, upstream reads and
cancellation. Bun 1.4.4, median of five 500-request batches after 100 warmups,
with synthetic streams and stubbed fetch: GET rejection 2.53 → 3.06 µs;
successful POST 31.71 → 11.45 µs. These timings include the host hashing change
and exclude network latency.

### Repository broker authority

`repository_broker.blood` extends the cached provider broker plan with
ordered eligibility, target, checkout, settings, credential and decision
checks, the turn pattern, refusal text and three-call limit. The typed
portal runs lazy host predicates. Binding, owner and settings reads still
start together; both settings fetches and both JSON reads remain paired.
The host checks the provider key before the turn ID and hashes the ordered
identity only after objective approval. Private values stay with the host.

`repository_requested_usd` multiplies the channel reservation by the call
limit. `repository_budget_exceeded` takes four f64 scalars and checks
`(spent + reserved) + requested * slots` with the objective tolerance.
Daily headroom retains its positive-limit guard and lazy usage read.

Against `0380a1e4`, 108 synthetic Bun cases matched results, errors and
ordered mock traces, including injected failures. Another 8,568 numeric
comparisons matched the original envelope across sibling counts, rounding
boundaries and nonfinite values. Warm median time per successful mock
authorization rose from 1.78 to 4.69 µs (four warmups, 21 alternating
batches of 1,000, no external I/O). Zero-import Wasm: 18,440,856 bytes,
SHA-256 `66bef87bdfb2aeee10e4b73dff460fbef4326c57a3946c7f86e60748723f7c92`.

### Controller startup and upstream status

The staged controller fixture failed all seven preflight cases after the proxy
adapter began loading Worker authentication through its constants import.
Reading the same constants from the Blood portal restores the controller's
dependency boundary. All 12 preflight and proxy configuration tests passed.

Both CHS pull requests ([#371](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/371)
and [#394](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/394))
were open with eight successful checks each. Stow [#208](https://github.com/chester-hill-solutions/stow-s3/pull/208)
merged as `e64f7b83`. The only changed file relative to the checkout used for
the local probes was a concurrency test. The latest stable release was still
`v0.4.4`; `0.5.0-rc.3` offered Darwin ARM64 only. Linux qualification remains
open, and both image pins are unchanged.

### Credential isolation in request plans

The GitHub review source, workflow runs, report, agent tools, Slack alerts
and check notification adapters replace a nonempty string token with a
single character. They restore it in the authorization header on the host.
The snapshot covers the designated slot only. Nested body fields named
`token` retain their original meaning. Review response parsing projects
the request lazily so that the response is serialized first and only once.

Transfer routing receives a capped UTF-16 length surrogate. Repository
import validation receives a bounded length surrogate or a line break,
and request assembly restores the peer token after a successful binding
check. Five synthetic retention tests failed before these changes;
they now pass. These checks cover the specified slots in Wasm memory,
without making guarantees about JS heap erasure or other request data.

All 4,512 differential cases matched. Repository request planning for
GitHub reviews measured 4.42 → 4.94 µs (11 batches of 1,000). The initial
approach copied the entire response and increased 1 MB parsing from
0.81 to 1.51 ms. Lazy projection measured 0.85 → 0.95 ms in a separate
19-call comparison.

### Provider configuration and operator GitHub onboarding

The controller reads its provider metadata, limits and errors directly from
the egress portal. The model reuses the workspace name alphabet with a
64-byte cap. The host supplies prefix, hexadecimal and length facts for the
scoped key. GitHub onboarding uses scalar stages for the method, token
alphabet and length, verification and vault acknowledgement. The host
trims the credential, supplies request headers, cancels the verification
response and writes token, login and timestamp in order. The CHS credential
catalog describes GitHub credentials; the operator route has its own
acceptance rules and Settings writes.

All 2,391 proxy comparisons and 1,536 mocked onboarding traces matched.
Proxy configuration measured 0.14 → 0.28 µs (13 batches of 10,000);
successful mocked onboarding measured 2.56 → 2.54 µs (11 batches of 500).
Both synthetic token probes found no matching credential in Wasm memory.
