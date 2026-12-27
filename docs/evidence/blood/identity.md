# Identity, tenancy, sign-in and vault

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](agents.md) · [Next](brokers.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 6617–7061.
Results and references to “current” apply to the revisions described below.

- [Identity health](#identity-health)
- [Settings conversation registry](#settings-conversation-registry)
- [Provider store read order](#provider-store-read-order)
- [Linear callback retries](#linear-callback-retries)
- [Browser Work scope](#browser-work-scope)
- [Public authentication configuration](#public-authentication-configuration)
- [Conversation registry read order](#conversation-registry-read-order)
- [Email authentication](#email-authentication)
- [Secret fields](#secret-fields)
- [Tenant provisioning](#tenant-provisioning)
- [Browser sessions and tenant bindings](#browser-sessions-and-tenant-bindings)
- [Slack OpenID Connect sign-in](#slack-openid-connect-sign-in)
- [Better Auth factory](#better-auth-factory)
- [Vault record migration](#vault-record-migration)
- [Workspace credential vault](#workspace-credential-vault)
- [Shared Worker routes](#shared-worker-routes)
- [Vault access](#vault-access)
- [Settings credential reads and writes](#settings-credential-reads-and-writes)
- [Vault namespace and account seed](#vault-namespace-and-account-seed)
- [Provider channel model](#provider-channel-model)
- [Authentication development origins](#authentication-development-origins)
- [Shared CHS text routines](#shared-chs-text-routines)
- [Archive master keys stay on the host](#archive-master-keys-stay-on-the-host)

## Migration notes

### Identity health

`identity_step(step, yes)` consumes one boolean at a time. Start at 1
(secret present). Positive results request the next observation in
`IdentityStep`; 0 succeeds and negative codes select a public error through
`identity_detail`. Each request keeps its own step across awaits.

The host reads bindings lazily and uses `tenancyMode`, `authConfigured` and
`signupEnabled`. An explicitly disabled signup still requires accounts.
Blood requests the routing schema first and only requests the account schema
after routing succeeds on an account deployment. SQL, secrets and exceptions
stay on the host. The readiness endpoint retains its aggregate 200/503 status.

### Settings conversation registry

`conversation_registry.blood` selects summary, full list, body read or empty
405 from method, path and scope facts. An empty `agentPrefix` lists the
whole registry with just `key` and `lastSeenAt`. A nonempty prefix returns
stored rows intact. The host uses native stable sort with Blood choosing the
direction of the numeric timestamp difference. This keeps storage order on
ties and JS coercion for malformed timestamps.

`registry_write` checks key truthiness before delete, retain or verify.
Delete ignores branch input. Only an omitted branch reads the old label;
explicit values including null go through `branchReference` before the clock
or put. The portal applies Blood's field lists using the access grant projection
helper. Raw keys, labels and rows stay in JS, including non-string keys that
undergo native concatenation for storage. Storage and validation errors
propagate through the Settings queue.

A temporary mocked differential against `affda8ad` matched 2,688 cases on
body consumption, ordered storage calls, response bytes, headers, status
and thrown error names/messages. Bun 1.4.4 median µs/request before → after:
32 rows global 6.82 → 6.90, scoped 7.76 → 8.41, retain 1.72 → 1.85,
verify 3.83 → 4.01. These are medians of three runs, each with three warmup
and 21 alternating measured batches of 200. Local timings varied with load
and include mock setup and recording, with no real storage latency.

### Provider store read order

A follow-up checked observable method getters and failed reads across 72
cases against `0790589e`. The route now checks scope before reading storage,
reads the method after storage succeeds, and accesses `next.revision` first
so a null body produces the original native TypeError. All 72 traces matched
after the fix. Only method flags cross the ABI.

### Linear callback retries

`src/retry.ts` uses the policy portal and three scalar exports in
`linear_retry.blood` for the default budget, attempt and wait gates, and
linear delay. This differs from the fixed delays for turn failures. The
host invokes the callback, schedules timers and preserves the thrown value,
including `undefined` when no attempt runs.

Against the original helper, all 630 combinations of budgets, delays and
success positions matched on callback counts, timer values and return or
throw identity. Cases included fractions, infinities, NaN and nullish
options. With an isolated Wasm build, seven warmed rounds of 10,000 first
successes measured 0.45 → 0.54 µs median per call.

### Browser Work scope

`browser_work_scope.blood` plans browser dispatch after `activeBrowserAgent`.
Bearer requests bypass selection. Only GET `/api/models` can pass without
an active agent after selection. Slack and team routes precede member
restrictions. Member checks and ordinary Work routes ignore empty segments;
management routes retain their exact path and prefix rules. The webhook
handler still owns key validation and requires both header comparisons
before dispatch. Unknown route tags deny access.

Ordinary conversation paths decode the key once, matching `safeDecode`'s
single leading BOM removal. Registry keys are already decoded. Both reuse
`is_conversation_key`, the tenancy parser and agent prefix to require an
exact agent and nonempty suffix. Shared-tenant event requests without a
matching home tenant receive 204 to avoid a stream outliving its grant.

The typed portal sends method, pathname, role, active IDs and a tenant
match flag. Registry rows use projection tags (skip, basic, with branch).
Blood supplies admin flags, budget default, preference limits, index
eligibility and error plans. The host keeps credentials, session and scope
values, headers, request bodies, Settings and D1 effects, native errors and
HTTP responses. Branch validation uses the existing repository adapter.

Against `e8ff616c`, 7,075 mocked Bun comparisons matched across both exports,
including recorded effects, header reads, statuses, response bytes and
exceptions. Median µs/call (11 alternating warm batches of 3,000, original
→ port): events 2.57 → 1.16, review patch 2.95 → 1.36, provider models
0.78 → 1.21, unknown route 0.88 → 1.26, ten-row registry 19.71 → 8.54.
These timings exclude real I/O. Zero-import Wasm: 18,281,420 bytes, SHA-256
`f0cd78ff58899bc56b7c6fd8bc705c100f05f054e5b89739e945a1456b4d63f1`.

### Public authentication configuration

`auth_config.blood` exports ordered checks for the Slack and signup flags,
the signing-secret length gate, and the GET and 405 response plans.
The host evaluates each list lazily, keeps the public path literal type,
and calls the CHS trusted-origin resolver. Only the UTF-16 length crosses
the ABI; the signing secret and other environment values stay on the host.

An isolated build matched 62,232 comparisons against `60bbcb7e` for property
read order, exceptions, booleans, routing, response bytes and headers.
Seven warmed rounds of 10,000 calls measured median times of 0.03 → 0.22 µs
for an empty environment and 0.93 → 2.36 µs for configured signup.

### Conversation registry read order

A second comparison against `affda8ad` added observable method, URL and
timestamp getters and injected failures. All 1,215 traces matched after
deferring scope reads to lists and delete-path reads to valid POSTs.
The adapter now queries the Blood sort direction once per list and uses
native subtraction in the original operand order.

### Email authentication

`auth_email.blood` selects ordered plans from exact route and method matches.
The five limited POSTs check the durable limiter before configuration or body
reads. Verification bypasses body rewriting. Only a 200 email sign-up becomes
the pending response. Session hooks attempt provisioning before binding and
log each failure independently.

`api-auth-email.ts` passes scalar facts to Wasm. The host keeps credentials,
tokens, URLs, request and response bodies, CHS redirect validation, Better Auth,
mail, SHA-256, SQL and the clock. The verification insert must win before a
claimed link is forwarded. Throws, HTTP errors, redirect errors and parsed JSON
without `status: true` request best-effort release. Location takes precedence
over JSON; unparseable responses retain the claim. Missing database or token
still delegates directly to Better Auth.

A temporary mocked differential against `16185a5d` matched 4,000 cases on
response status, headers, bytes, thrown errors, body consumption, forwarded
requests and ordered effects including SQL bindings. No mail was sent.
Bun 1.4.4 median µs/request before → after: sign-up 5.91 → 6.28, ordinary
JSON POST 5.14 → 5.81, claimed verification 10.99 → 10.99 (three warmups,
21 alternating batches of 150). Timings include mock recording and exclude
network and database latency.

### Secret fields

`secret_fields.blood` shares the Slack form secret prefix and predicate.
`secret_vault_key` validates a raw field key and returns the vault name or
empty text. `select_secret_fields` takes only keys and hidden flags, rejecting
hidden secrets before the host reads answers. An empty selection preserves
the original answer object.

`src/secret-fields.ts` snapshots answers locally. `plan_secret_fields` receives
only selected keys, required/missing/text flags and UTF-8 byte counts. It checks
duplicates even for omitted fields and returns either an indexed error or the
ordered deletions and writes with receipts. TypeScript substitutes the local
title in required-field errors, throws `SecretFieldError`, and starts writes
concurrently after validation. A failed write rejects the batch; other writes
may still complete. Neither answer values nor form defaults cross this ABI.

### Tenant provisioning

`tenant_provisioning.blood` selects the session, tenant and agent steps from
presence and insert results. It supplies display-name precedence and limits,
the legacy key and suffix, creation flags and exact error messages. The
portal reuses tenancy validation and changed-row decoding. The provisioning
ABI receives only scalar facts. TypeScript keeps names and email private,
trims lazily, and slices at 200 UTF-16 units even across a surrogate pair.
SQL, clock, UUIDs, exceptions and failure telemetry stay on the host.

The conditional tenant insert precedes any owner lookup. An existing agent
bypasses key derivation. After either outcome of the conditional agent insert,
both callers use the ordered agent read-back. A missing winner fails once.

A temporary differential against `21e9f224` matched 5,000 mocked traces
(results, errors, clock, UUID, SQL and bindings) and 28 ID checks. Bun 1.4.4
median µs/call before → after: create 6.58 → 7.02, existing 2.82 → 2.78,
repair 5.32 → 6.37. These are medians of three runs with three warmups and
21 alternating batches of 300 calls each. Mock timings varied with load and
exclude D1 latency.

### Browser sessions and tenant bindings

`auth_session.blood` and `src/blood/api-auth-session.ts` validate identities
and binding fields, plan Settings routes and PUT inheritance, select the
first binding in tenant order, and enforce expiry, absolute and idle limits.
Bearer checks stop at the first match. Cookie requests resolve revocation,
user and tenant before checking the method, origin, secret and CSRF match.
A binding lookup exception closes access with 503. Blood names the next
effect and supplies the denial statuses, messages and Allow headers.

`src/auth-session.ts` keeps session IDs and their format check, raw headers,
credentials, HMAC inputs and outputs, timing-safe comparisons, Better Auth,
SQL, Settings I/O and HTTP responses on the host. The ABI passes presence
and match flags, public identity fields, method and numeric dates. Missing
dates use NaN. PUT distinguishes omission (inherit) from null (clear).

Against `e5c56e50`, 19,360 mocked Bun comparisons matched, including response
bytes, header and environment reads, storage effects and native errors.
Median µs/call over 11 alternating warm batches of 5,000 (original → port):
session window 0.020 → 0.048, stored binding 0.484 → 0.380, API bearer
0.278 → 0.560. These measurements exclude network and storage latency.
Zero-import Wasm: 18,289,934 bytes, SHA-256
`d288c8c389b5174045425f7c3e8102139ef22cb5d56ffa43681770cbb8d584db`.

### Slack OpenID Connect sign-in

`auth_slack.blood` plans route and method precedence, redirect and profile
validation, nonce reservation, callback checks, consumption, exchange, tenant
lookup, user resolution and session binding. `src/blood/api-auth-slack.ts`
passes flags, lengths and public status labels. A pending check uses `-1`;
the consume outcome distinguishes replay, success and storage failure.

`src/auth-slack.ts` keeps URL and cookie parsing, private field matching,
Web Crypto, vault access, Better Auth, SQL, HTTP, exceptions and audit data
on the host. The callback verifies the signature before parsing the payload,
then checks expiry, redirects and browser binding before consuming. Provider
errors and missing codes spend the nonce. Binding failure is audited before
sign-in success and does not invalidate the session.

Against `ac3152f4`, 1,100 mocked Bun comparisons matched, including two
requests per route case, effect and audit order, response bodies, headers
(random state nonce normalized) and thrown errors. Median µs/call across
11 alternating warm batches of 10,000 (original → port): configuration
0.715 → 0.925, identity 0.117 → 0.115. No external services were contacted.
Zero-import Wasm: 18,296,053 bytes, SHA-256
`1ae2e81cf7259d3be627c272fd5d03256b9ef4d20828ea5ceec3069af1e5070c`.

### Better Auth factory

`auth_factory.blood` supplies the session, cookie, password, verification,
limiter and hardening settings. It selects the first missing binding error
(TENANCY, APP_ORIGIN, BETTER_AUTH_SECRET), accepts either session cookie
name and translates the signup and limiter flags into Better Auth options.
`src/blood/api-auth-factory.ts` decodes the static defaults once. Its Wasm
calls take only presence or match flags and output buffers.

`src/auth.ts` builds fresh options and hooks per call. It retains native
`AuthConfigError`, HTTP parsing, URL normalization and trusted-origin
matching, CHS validation and hardening, Drizzle, Better Auth, mail and logs.
`signupEnabled` in `src/auth-config.ts` remains the source of signup eligibility.
The factory ABI receives no cookies, credentials, user data or origins.

Against `e079b2d0`, 3,289 Bun comparisons matched, covering configuration
and getter failures, option order, callback effects, cookies and origins.
Drizzle, Better Auth, mail and logs were mocked; CHS validation ran locally.
Median µs/call over 11 alternating warm batches of 10,000 (original → port):
factory 2.673 → 4.312, cookie detection 0.132 → 0.125. These measurements
exclude real provider setup and I/O. Zero-import Wasm: 18,298,615 bytes,
SHA-256 `e4da38ea1cec47375714f6d6dd6d972845b0a2de19d6c25590b2aac984d9cb9f`.

### Vault record migration

`src/vault-records.ts` passes prefix observations, UTF-16 offsets, string
lengths (`-1` for non-strings, capped at one for timestamps), target absence and counts through
`src/blood/api-vault-records.ts`. `blood/backend/vault_records.blood` decides
staleness, legacy identity validity, read eligibility, replay, timestamp
selection, null metadata, reporting and the final guard. The host inserts
the original sample key at the guard's NUL slot. Keys, ciphertext and dates
never enter Wasm.

The host snapshots and filters before starting concurrent reads. Each record
deletes its legacy key only after a successful put or a read of an existing
target (including `null`). A failed delete can therefore replay without
overwriting the target. `Promise.all` retains input order for skips; rejection
does not roll back siblings. Settings' `blockConcurrencyWhile` guards startup.
Only a completed migration reaches telemetry and the fresh guard listing.

### Workspace credential vault

`workspace_credential_vault.blood` receives scalar observations from
`src/blood/api-workspace-credential-vault.ts`. `workspace_credential_target`
checks the UTF-16 namespace length, then requests the team and user matches
in order, owner hash comparison, configured connection lookup and connection
hash. The existing Blood tenancy parser selects the agent or legacy scope.
TypeScript uses the workspace actor pattern and hashes the original JSON
arrays `[namespace, team, user]` and `[url, auth]` without normalization.

`workspace_credential_read` distinguishes unavailable, get-secret, missing
and check-status. The host opens the account vault even after a failed
lookup, logs only after status resolves and returns that same result.
`workspace_credential_remember` checks key length, printable ASCII and a
nonnegative safe verification time before opening a transaction. The host
supplies only the key length and character-class match to this ABI.
`workspace_credential_transaction` requires a vault before reading the stamp.
Equal or newer stamps succeed without writes; otherwise the host awaits the
secret write before storing the stamp. Missing stamps permit promotion at
time zero. Native errors propagate and prevent subsequent effects.

### Shared Worker routes

`worker_routes.blood` drives `src/worker-routes.ts` through `worker_route_step`.
The typed portal passes two UTF-8 slices (operation and observation) and a
scalar (length, presence or comparison result). Settings packs body presence
in bit 0 and a non-nullish method in bit 1. JSON results name the next read,
a forwarding plan, an error or a miss. Unknown operations and invalid UTF-8
return `-2`; `-1` requests a larger output buffer.

The host keeps binding lookups, key stamping, HTTP objects, body serialization
and native exceptions. The token gate requests the existing `bearerAuthorized`
helper only when configured. The route ABI receives only the two booleans.
Alert deletion alone reads the query. Settings omits `body` only for undefined
input, even when serializing a present value produces undefined.

Turn lists and replies fetch directly; a valid detail records before fetch.
Interaction classification and forwarding share the same plan. Forwarding
records before reading the method again, then either fetches directly or
awaits `text()` before posting. Turn IDs and proxy segments use `safeDecode` once.
The host decodes interaction IDs once, removes one leading BOM and applies
`encodeURIComponent` when constructing the target. Proxy segments reject decoded
dots and separators, retain empty strings and stop at the first refusal.

### Vault access

`blood/backend/vault_access.blood` receives only flags. `vault_access_open`
selects vault passthrough or the missing-key 503. `vault_access_failure`
plans a 500, adding `VAULT_UNREADABLE` only for reads. A null message slot
requests the native `Error.message` (including an empty string); other throws
use the fallback. `vault_access_projection` supplies the `keys` and `value`
field names once per isolate through `src/blood/api-vault-access.ts`.

`src/vault-access.ts` keeps construction, storage, workspace and key names,
decrypted values, exceptions and HTTP on the host. It awaits each read once
and serializes inside the same try block, so a serialization failure follows
the corresponding read or construction path.

Against `55840d05`, 392 Bun mock comparisons matched across vault identity,
argument order, sync throws, rejected reads, message getters, JSON edge cases
and injected response failures. Median µs/call over 11 alternating warm batches
(original → port): open 0.021 → 0.141 (50,000 calls/batch); missing 0.232 →
0.420, unreadable 0.469 → 0.811, list 0.356 → 0.532, secret 0.337 → 0.785
(4,000 each). These measure mock calls and response construction without
storage, decryption or network I/O. Zero-import Wasm: 18,301,315 bytes,
SHA-256 `438b86204daa4703f7b360ad103477b77b6f5564a5015884660395c4fcc35f36`.

### Settings credential reads and writes

`credential_read.blood` selects the read path and returns ordered failure
fields, event names, the non-Error fallback and the write refusal message.
`src/blood/api-vault-access.ts` passes only success, exception and detail
flags. Each failure gets fresh fields; the host fills existing slots so a
missing reason remains absent and an empty native message remains present.

`src/credential-read.ts` keeps Settings HTTP, request serialization, status,
keys, values, raw details, exceptions and logging on the host. Literal
`body.value` and `body.error` accesses preserve Bun's null-body diagnostics.
Only a refused read tolerates a rejected JSON parse. Write transport errors
propagate; an HTTP refusal logs before throwing.

Against `a78af357`, 748 Bun mock comparisons matched, including getter order,
own telemetry keys, JSON failures, logger throws and native errors. Median
µs/call across 11 alternating warm batches of 10,000 (original → port):
read 0.194 → 0.352, refused read 0.633 → 1.715, write 0.195 → 0.361,
refused write 1.023 → 2.482. These omit network, storage and log output.
Zero-import Wasm: 18,303,250 bytes, SHA-256
`4f1385a598d6d0f719f5a4da81fc0c94ece89667f17b28238d69f0525125985c`.

### Vault namespace and account seed

`blood/backend/vault.blood` supplies the Settings name grammar, workspace
separator, migration default, onboarding key and refusal messages once per
isolate. The portal imports only the Wasm runtime. Existing tenancy parsing
and validation stay in their original order. The new exports receive flags
only; the host matches Settings names case-insensitively and binds the
original ID spelling. It keeps DO handles, archive fingerprints, master
keys, CHS Vault construction, storage and native exceptions.

`vault_route` selects bound agents before requesting tenancy mode. Exact
onboarding bypasses that read for Settings only. Other unbound Settings
requests need legacy mode; strict mode throws before opening any handle.
Unbound seeds select the shared default agent in strict mode and undefined
in legacy mode. `vault_configured` preserves an empty workspace override
and disables construction for an empty master key.

Against `cb524cde`, 1,706 Bun mock comparisons matched, including throwing
mode getters, default-agent identity, malformed names and key errors. Median
µs/call across 11 alternating warm batches of 10,000 (original → port,
shared tenancy runtime): bound Settings name 1.255 → 1.122, strict onboarding
seed 1.087 → 1.106, scoped Settings workspace 1.018 → 1.088. No storage or
network I/O. Zero-import Wasm: 18,306,592 bytes, SHA-256
`0639b49138fe55e6c48e7f04b048c7f10c89ab447c374b2f168fa7adcf58202b`.

### Provider channel model

`channel_model_plan` takes structural facts at each effect boundary. The host
reads the Vault key, requests a grant only on approval, checks authority
immediately before sending, and records the original upstream status before
the proxy rewrites it. Only 400, 401, 403, 404, 422 and 429 imply rejection
on a failed reply. A failed authority check supplies 403. Other failed or
unreadable replies leave the outcome unknown.

The host retains the bounded JSON reader, typed projection and finish-reason
enum, measures tool identifiers and checks the escaped secret against the
serialized public result. Blood checks the choice, assistant, tool, usage and
secret facts before reporting. No credentials, identifiers, arguments or
message strings cross this ABI. `channel_model_cost` accepts five binary64
counts and returns -1 on invalid usage. It shares the accounting count check
and preserves Luna's cache-write arithmetic, 272,000-token threshold and
unrounded result. `channel_model_reservation` returns USD 0.266.

Reservation denial returns the ledger status before reading JSON. A successful
hold needs an acknowledged matching ID and a truthy date. Charged settlement
requires a usage acknowledgement before release; uncharged settlement goes
straight to release. The host keeps the ledger bodies, native JSON exceptions
and transport failures.

Against `2089ba24`, 363 synthetic Bun inference and 195 ledger comparisons matched.
Median
µs per mocked call across 11 alternating warm batches of 200: original 411.87,
Blood 413.92. No live provider or storage calls. Zero-import Wasm: 18,340,831
bytes, SHA-256 `4d27f1c80de5de5a3bd709026e73ae27508a13fb711af9238b54fa6443fe8375`.

### Authentication development origins

`auth_local_origin` gates the HTTP development exception on the canonical
hostname. The host retains WHATWG URL parsing, JS whitespace handling,
explicit origin order and CHS strict validation. No raw URL, credentials,
path or query cross the ABI.

Against `3dcd1133`, 3,377 mock configurations matched on the local flag,
environment reads, returned origins and exceptions. Seven warmed rounds of
10,000 localhost checks in isolation measured 0.11 → 0.30 µs per call.

### Shared CHS text routines

[CHS PR #371](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/371) contains the upstream implementation and tests at `35e7b00`.

[CHS encoding](../../../blood/vendor/encoding/README.md) owns UTF-16 length,
whole-scalar prefixes, ECMAScript whitespace, trimming and URI component
encoding. The Blood workspace links these into Aboiteau's single module.
Slack and automation now use the same prefix routine as CHS email scanning,
DNS TXT selection and corpus excerpts. Review evidence and form truncation
retain lossy UTF-16 slicing where a split pair must become U+FFFD.

The isolated zero-import Wasm probe matched JS on 1,112,064 scalar
whitespace tests, 7,739 prefix boundaries, 1,005 lengths, and 2,522
trim and URI component results. The upstream regression suite covers BOM,
NEXT LINE, combining marks and astral characters at the limit.

### Archive master keys stay on the host

The archive portal assigns a temporary numeric string to each distinct
master. Only these identifiers and empty slots cross the Wasm boundary.
The host trims retained entries and preserves active-key whitespace. Blood
orders the identifiers, drops duplicates and refuses an empty ring. This
keeps master values out of both reusable buffers.

The previous implementation left synthetic keys in linear memory after
return. The regression test now checks both portal methods. Against
`f9768ce2`, 18,522 synthetic comparisons matched, including unpaired
surrogates, commas, empty entries and Unicode whitespace. Seven rounds of
10,000 two-key plans measured a median 5.48 → 4.95 µs per call under load.
