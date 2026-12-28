# Dispatch, queue recovery, settings and token handling

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](objectives.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 8182–8652.
Results and references to “current” apply to the revisions described below.

- [Stow check history](#stow-check-history)
- [Worker onboarding and GitHub callback](#worker-onboarding-and-github-callback)
- [Credential operation presets](#credential-operation-presets)
- [Settings Durable Object dispatch](#settings-durable-object-dispatch)
- [Conversation repository selection and acknowledgements](#conversation-repository-selection-and-acknowledgements)
- [Worker conversation forwarding](#worker-conversation-forwarding)
- [Archive framing](#archive-framing)
- [Workspace egress](#workspace-egress)
- [Conversation queue cancellation, stops and settlement](#conversation-queue-cancellation-stops-and-settlement)
- [Queue insertion, tool activity and cleanup](#queue-insertion-tool-activity-and-cleanup)
- [Stored conversation reads and patch guards](#stored-conversation-reads-and-patch-guards)
- [Settings operator reconciliation (2026-12-26)](#settings-operator-reconciliation-2026-12-26)
- [Conversation admission, checkpoint and recovery wakes](#conversation-admission-checkpoint-and-recovery-wakes)
- [Conversation client recovery, preparation and workspace sync](#conversation-client-recovery-preparation-and-workspace-sync)
- [Conversation identity, running lease adoption, context and delivery](#conversation-identity-running-lease-adoption-context-and-delivery)
- [Settings request validation and writes (2026-12-26)](#settings-request-validation-and-writes-2026-12-26)
- [Settings daily totals and counters](#settings-daily-totals-and-counters)
- [Worker access and session selection](#worker-access-and-session-selection)
- [Slack destination verification](#slack-destination-verification)
- [Settings OAuth state](#settings-oauth-state)
- [Conversation reply archives and history](#conversation-reply-archives-and-history)
- [Settings operator import and historical opening (2026-12-26)](#settings-operator-import-and-historical-opening-2026-12-26)
- [Conversation command notices](#conversation-command-notices)
- [Workspace publication access](#workspace-publication-access)
- [Slack destination token projection](#slack-destination-token-projection)

## Migration notes

### Stow check history

The Stow history steps enforce the 64-revision bound before each read, check
the returned revision ID before inspecting files and charge the imported base
against the 4 MiB total. Native check publications preserve their predecessor
only if the Git tree matches. The host compares paths, original bytes, file
modes and repository receipts in the original order. The history ABI receives
only scalar observations and sizes.

Against `f8740690`, 792 mocked histories matched, covering cycles, wrong IDs,
missing parents, byte and depth boundaries, import errors, injected failures
and check-only revisions. Median time for eight changes plus their base rose
from 3.82 to 6.25 µs over thirteen alternating batches of 1,000, excluding
real Git and Stow I/O. Four native, 70 Bun and 18 Workers tests passed, as did
typecheck and quality. The branch lint scan excluded the pre-existing
`.board/rb-diff.ts` via temporary configuration.

### Worker onboarding and GitHub callback

`onboarding.blood` supplies the route observations, effect transitions and
reply layout for `handleOnboarding` and `handleGithubCallback`. The dedicated
`wasm-worker-onboarding.js` bridge uses the existing proxy allowlist. Only
step IDs and boolean observations cross the new scalar ABI. The Worker owns
GitHub credentials, OAuth state, CHS vault key derivation, checkpoint bytes,
JSON field evaluation and I/O. It reads provider status only when Settings
has no connection timestamp and decodes only a successful status response.
A missing vault logs the skip under the existing encryption policy. A failed
checkpoint still permits completion without recording a new connection.

Two temporary Workers differentials against `bbce383b` matched 274 mocked
traces: 144 route/response combinations and 130 order and fault cases with
instrumented getters, settings, snapshot writes and GitHub calls. No live
requests. Two focused native tests, eight Bun tests and eleven Workers tests
(`--maxWorkers=1`) passed. Blood check and lint were clean. Six lint
allowances were removed. The zero-import Wasm grew by 1,897 bytes to
19,430,330 bytes (SHA-256
`4e810a7c3872f3f45e0313cf07eb418fd1e55f9cf42f1ef3157fb051c78ea2f2`).

Bun 1.4.4 median process CPU per call in µs (original → port): status
1.248 → 1.506, finish 1.066 → 1.784, callback 1.486 → 2.070. The extracted
handlers used in-memory settings, a recorded connection with an unavailable
checkpoint and a successful mock GitHub profile. One warmup and seven
alternating batches of 1,000 calls per version exclude real I/O latency.

### Credential operation presets

The Worker and standalone broker read one table at module initialization.
Aboiteau requests only Resend, Cloudflare and GitHub from the CHS Blood
catalog at `48a7b767d29befb5a08ac417ef97d556bb6cccb3`. Google Search Console
remains disabled. The TypeScript portal restores the shared GET object,
preserving reference equality and the exported table's property order.

The complete table and ten lookups matched the previous module, including
inherited keys and unknown providers. The CHS rules matched all four
TypeScript presets on Blood 0.0.19 and 0.0.22. Median cached lookup time was
10.83 ns before and 9.59 ns after over thirteen alternating batches of
100,000. These timings exclude module initialization. The branch passed
1,695 Blood tests, 21 Bun tests across both hosts, 20 Workers tests,
typecheck, quality and Blood lint. The Wasm has zero imports.

### Settings Durable Object dispatch

Blood exports one ordered plan at initialization. The host matches paths
locally and checks methods exactly, only after a path match. The routing ABI
takes no request input. Intake bypasses the promise tail; credential POSTs
join it directly. Other requests probe provider jobs, then accounting, before
the remaining handlers and the auth/404 fallback. A successful probe or
exception stops evaluation. Domain handlers retain their own verb checks.

Against `c0fcdaf8`, 46 paths × 9 method strings matched on status, headers,
body or thrown error, body consumption and ordered storage calls with empty
mock storage and `{}` bodies. Median time per fetch was 4.35 µs before and
3.89 µs after across six GET paths, one warmup and nine alternating batches
of 1,200 per version in Bun. This excludes startup and real I/O. One focused
native test, 45 Bun tests, 42 Workers tests, typecheck, quality and Blood
build/check/lint passed. The rebuilt Wasm has zero imports.

### Conversation repository selection and acknowledgements

`state_repository.blood` supplies the allowed pre-start fields and requests
observations in order. A stored binding takes precedence over freshness.
An import checks the receipt and incoming identity before reading prior
evidence. Matching retries skip storage writes unless a pending binding
still needs to be resolved. The host reuses the Blood repository parsers,
selection comparison and Slack history checks. The new ABI receives only
scalar facts; unknown keys, private state and object references stay local.

Against `c0fcdaf8`, 2,226 two-attempt scenarios matched on results, errors,
storage reads and writes, getter traces and candidate identity. They included
malformed state and lost write acknowledgements. A local in-memory benchmark
alternated eleven measured batches of 1,500 operations per version after
warmup, evenly mixing fresh selection, receipt retry and import retry.
Median time was 21.25 µs per operation before and 20.49 µs after. These
measurements exclude Durable Object storage latency.

Focused runs passed 18 native Blood tests, 27 Bun tests and 18 Workers
tests with one worker. The rebuilt Wasm has zero imports. The migration
removed the freshness helper's complexity allowance.

### Worker conversation forwarding

Blood supplies a cached forwarding table for intake, workspace operations,
messages, event streams, deletion, permissions and unmatched requests. The
host applies the ordered rules locally so these checks never send path
segments or event cursors to Wasm. Against `66710e9b`, 1,764 mocked traces
matched including method getter order, empty and absent cursors, response
status, recording and deletion cleanup. Median mocked GET time was 2.30 →
2.49 µs across thirteen alternating batches of 1,000. Ten native, six Bun
and 57 Workers tests passed. Typecheck and quality passed with the existing
`.board/rb-diff.ts` excluded from the scratch lint scope.

### Archive framing

The buffered and streaming readers use scalar Blood steps for lengths, magic
bytes, completion and trailing data. The stream reader waits for fragments
and ignores the chunk size as before. Workspace checks and archive writes
share one encrypted-length calculation. Keys, IVs, ciphertext, plaintext,
authenticated encryption, byte views and stream operations stay in the host.

Against `c0fcdaf8`, 2,057 length and reader comparisons matched across both
writers and all prefix lengths of eight fixtures. Median buffered 1 KiB
decryption rose from 28.92 to 33.09 µs in thirteen alternating batches of
100. One native suite, seven Bun and 32 Workers tests passed, plus typecheck,
Blood check and lint, and quality excluding the existing `.board/rb-diff.ts`
from scratch lint configuration. Two complexity allowances and one strict
test diagnostic were removed.

### Workspace egress

The Internet policy module supplies the interceptor's scheme/port table,
method refusals, exact and prefix header exclusions, settings constraints,
hash domain, manual redirect mode and refusal responses. The host applies
this cached table to WHATWG URL and Headers observations. Credentials, header
values and bodies stay out of the table ABI. Existing agent and Internet
policy helpers still validate the scope and destination.

Against `6eed0c5e`, 4,104 mocked traces matched across six URLs, six methods,
19 headers and six scope/settings conditions. Median mocked GET rose from
1.82 to 2.01 µs across thirteen alternating batches of 1,000. Seven native,
eight Bun and nine Workers tests passed, along with typecheck, Blood check
and lint, and quality (existing `.board/rb-diff.ts` excluded in scratch).

### Conversation queue cancellation, stops and settlement

`state_queue.blood` checks FIFO ownership, admission claims, active turn
eligibility and stop evidence. A claimed head cannot be cancelled, but a
later waiting entry can. Only a verified observation overrides a failed
outcome. The host samples the clock before checking whether to mark a
cancellation settled. It keeps the original serialized transaction, queue
slices, spreads, and archive writes. The new exports accept only numeric
stages and boolean observations. Existing `turns.blood` calls still handle
record lookup, evidence, transitions, revision blocking and queue clearing
through their existing JSON interface.

Against the store at `c3a2268b`, 4,320 calls matched on results, exceptions,
clock and storage order, serialized writes and retained references. Cases
included missing IDs, malformed entries, throwing getters and storage faults.
Both stores used the same turn helpers. A Bun benchmark with a fixed in-memory
snapshot alternated nine measured batches of 1,100 calls per version after
warmup. Median time was 29.99 µs before and 26.00 µs after, excluding real
storage latency. Focused runs passed 25 native tests, 57 Bun tests and 46
Workers tests with one worker. Blood build, check and lint, typecheck and
quality passed. The rebuilt Wasm has zero imports.

### Queue insertion, tool activity and cleanup

Queue insertion reuses the default Blood capacity. Replacement checks the
admission claim instead of capacity. Scalar tool observations check the
active turn and session before reading timestamps. The start boundary is
inclusive and the last observation is exclusive. No tool or message payload
is passed to the new scalar calls.

Conversation cleanup checks for unresolved work both before draining and
inside the usage fence. The existing conversation ABI supplies refusals,
active phases, lazy work probes and ordered deletion effects. Reply and
access cleanup still run together. Only constant decisions are cached.

Against `67b64fe2`, 5,000 queue and activity traces matched. Against
`20c0ee48`, 480 cleanup traces matched including refusal paths, injected
exceptions and ordered calls. Thirteen alternating batches measured 2.95 →
3.17 µs per mocked queue/activity operation (1,000 per batch) and 3.00 →
7.29 µs per successful mocked cleanup (500 per batch). The first cleanup
run was 4.05 → 16.83 µs under load. No real storage latency is included.

The integrated run passed 1,712 Blood tests (1,695 cached), 48 focused Bun
tests and 44 Workers tests. Typecheck, build, check, lint and quality passed.
Quality excluded the three unrelated `.eval.*` snapshots. The conversation
file limit fell by two lines and the active-work complexity allowance was removed.

### Stored conversation reads and patch guards

Blood selects the current queue or legacy singleton, supplies its defaults,
and orders protected patch keys. The host preserves the spread order and
repeated getter reads, including the legacy acceptance of arrays in object
fields. Stored values and queued messages stay on the host.

Against `3677acd6`, 10,000 mixed stored rows and 1,500 getter/fault traces
matched. Median normalization increased from 0.196 to 0.367 µs across
thirteen alternating batches of 10,000. Eight native, 59 Bun and 53 Workers
tests passed, plus build, check, lint, typecheck and quality. The previous
read complexity allowance was removed.

### Settings operator reconciliation (2026-12-26)

`settings_operator.blood` supplies the historical day classification, ordered
blockers and preview guards, replay field selection, conflict labels, statuses
and write order. The dedicated ABI accepts flags and numeric totals. IDs,
receipts, proposals and evidence stay out of these new calls. The existing
source inventory, budget arithmetic, key builders and digest helpers retain
their own contracts.

Settings reads each predicate lazily, hashes the original JSON field order,
and preserves repeated observation blockers. It adds aggregate values in JS
before the finite check so malformed values retain their coercions and errors.
Measured imports write aggregate, source and coverage before the common hold
deletion, retirement, receipt and owner writes in the same transaction.

Against `20c0ee48`, 1,820 trace comparisons across 23 scenarios including
injected failures matched getters, storage operations, clock calls, canonical
JSON, responses and errors. A Bun benchmark of successful measured applies
with mock storage, ledger, budget, keys and digests took 15.98 µs before and
16.83 µs after (median of nine alternating 10,000-call batches after two
warmups). This excludes real I/O and startup. Wasm grew by 2,681 bytes to
19,448,123 bytes with zero imports.

### Conversation admission, checkpoint and recovery wakes

`conversation_wakes.blood` takes one numeric step and one boolean observation
per call. Queue IDs, reservation details, session IDs and deadlines stay in
the host. Retry handlers check admission, pump and recovery activity in that
order. Recovery checks its own activity first. A missing checkpoint deadline
uses the Blood checkpoint delay; zero still triggers a patch without reading
the fallback clock. The queue delay and stale-action rules use the existing
Blood helpers.

A stale admission must still belong to the wake inside the transaction.
The current head determines the new phase. After the patch, a remaining
head permits scheduling with the original queue ID and deadline. A dispatched
wake can resume observation without sending the prompt again.

Against `67b64fe2`, 4,800 in-memory handler calls and 4,800 repeats with an
injected fault matched on results, errors, getter and clock order, writes,
transactions, logs and scheduled jobs. These included 37 errors from queue
getters changing between reads. A further 1,125 combinations of changing
queue getters matched across admission, post-drain and stale recovery reads.
A Bun benchmark with equal batches of admission, checkpoint, stale and
dispatched wakes alternated nine
measured batches of 8,000 calls per version after two warmup rounds. Median
time rose from 0.41 to 1.16 µs per call with a fixed clock and mocked I/O.

Focused runs passed 11 native, 20 Bun and 27 Workers tests (one worker).
Blood build, check and lint, typecheck and quality passed. The Wasm has
zero imports.

### Conversation client recovery, preparation and workspace sync

`conversation_client.blood` orders the host's observations. The typed ABI
takes a step and a boolean, or the numeric failure count for the recycle
threshold. Error objects, message text, credentials, bindings, ports and
generation IDs stay in the host. The five policy exceptions short-circuit
before transport and slow-start checks. A second counted failure resets the
counter even when no port was borrowed. With exclusive access, port identity
must match before reading the generation. Only a confirmed stop releases the
lease, including after a failed bound start.

Preparation checks maintenance before repair and samples repair activity
again after readiness. Startup validates the stored binding before selecting
an image, obtaining a token and acquiring a lease. Workspace sync reuses the
wake activity checks and launches all three pending probes together only
after the local checks pass.

Against `d8758ff3`, 3,136 in-memory cases plus 13,496 injected-fault
comparisons matched across the four methods. The harness traced prototype
and getter reads, clock calls, error and port identity, counters and effects.
A fixed-clock Bun benchmark with mocked I/O and equal shares of the four
methods measured 1.91 µs before and 2.27 µs after per call, including fixture
setup (median of nine alternating 8,000-call batches after two warmups).
The zero-import Wasm grew by 1,178 bytes to 19,458,776 bytes.

### Conversation identity, running lease adoption, context and delivery

The Conversation route module exports `conversation_boundary` for ordered
boolean probes. The host compares keys and sends only the result. A canonical
mismatch stops before reading the bound key. Binding rechecks ownership.
Native lease adoption checks container, transport, URL and onboarding before
running state, stored intent and renewal job. Only scheduling reads the clock.

The existing route replies supply identity mismatch (400), missing session
(404) and context failure (502). Storage errors propagate. Context messages
and error details stay in the host. Delivery reads storage only for a nullish
turn and copies only for a truthy turn. Append, SSE and Slack share one event;
the explicit Slack opt-out is read after publication.

Against `c0ff6c65`, 1,476 mocked cases and 7,019 injected failures matched
on getter and effect traces, response status and body, event references and
propagated error identity. A fixed-clock Bun benchmark including fixture setup
measured 0.68 µs before and 0.95 µs after per call (equal shares of the four
paths, median of nine alternating 8,000-call batches after two warmups).
The rebuilt Wasm is 19,454,336 bytes with zero imports.

### Settings request validation and writes (2026-12-26)

`settings_validation.blood` supplies page and recovery patterns, ordered
guards, owner effects, proof and secret gates, combined permission limits,
errors and write fields. The dedicated ABI takes flags and counts only.
The host retains cursor text, IDs, proposals, proof bytes, vault keys and
values. Existing collector, proposal, settings and bounds helpers retain
their own contracts.

The host captures cutover fields before checking them, hashes only parsed
proposals, and checks vault availability before reading the body. Settings
PUT starts both reads together and bumps the version after checking merged
rules. Onboarding reads the patch first, merges it and keeps the version.

Against `d8758ff3`, 1,124 mocked handler comparisons matched responses,
errors and effect traces with a fixed clock. Successful cutover validation
in Bun took 0.227 µs before and 0.293 µs after (median of seven 30,000-call
batches after warmup, excluding JSON parsing and storage). The Wasm grew
2,957 bytes to 19,460,555 bytes and has zero imports.

### Settings daily totals and counters

Daily usage reuses the Blood legacy-owner and positive-amount helpers and
preserves input/output reads, conversation deduplication, field order and
the warning-count shortcut. The budget ABI supplies counter defaults, lease
and warning keys, validation errors and the mark-before-receipt alert plan.
The host retains JS addition, date bucketing and storage access.

Against `c9282e13`, 4,000 mocked traces matched across eight actions including
storage failures and non-finite counters. Median time was 3.86 → 4.10 µs
across thirteen alternating batches of 1,000. Four native tests, 57 Settings
Bun tests and 25 Workers tests passed. Build, check, lint, typecheck and
quality passed with `.board/rb-diff.ts` excluded in scratch configuration.

### Worker access and session selection

The Worker caches Blood's `dispatch` and `access` tables. After the body
limit, the host invokes each named handler in order. Account routes can
decline synchronously; MCP and tenancy can decline after an await.
Authentication failures and access denials return before cookie merging.
The setup gate precedes MCP interaction checks. Automation DELETE still
matches the suffix independently of the conversation prefix.

The access matcher uses local path comparisons and the existing API, MCP
or session classification. It sends no identity, URL segment, cookie or
credential to Wasm. The interaction rules also supply forwarding targets.
Only GET selects session context; agent selection delegates method checks
to its handler. Other requests reach the browser boundary before the API.

In the initial migration, 6,192 mocked traces against `f8a970f6` matched for handler order, method
reads, refusals, exceptions, authority flags and cookie merging. Median
mocked MCP question denial took 3.79 → 1.25 µs over thirteen alternating
batches of 1,000. The compatibility follow-up retained all original
`workerRouteStep` operations and the `isConversationInteractionRequest`
predicate, which shares the host matcher with forwarding. All 2,509 Wasm
export names and kinds matched `f8a970f6`, as did 960 route-step comparisons,
84 agent paths and 1,152 interaction cases. The rebuilt Wasm is 19,462,325
bytes. Focused checks passed: 22 native, 13 Bun and 81 Workers tests.

### Slack destination verification

The Worker validates parsed JSON using field count, UTF-16 lengths, nullable
markers and the revision. The shared browser-facing Zod contract remains
available. The destination comparison previously left the bot token in
reusable memory. It now uses the existing private instance helper, which
clears the input and every memory page in `finally`. A synthetic marker
test failed before the change and passed afterward.

All 8,000 request checks matched the strict schema, and 400 token comparisons
matched the previous ABI. Valid request checks measured 0.60 → 0.033 µs
(thirteen alternating batches of 10,000). Isolation increased the comparison
from 7.36 µs to 1.40 ms (nine alternating batches of 20). This comparison
runs after the Slack probe. No live Slack requests were made.

Passed 18 native tests, 13 Bun tests, 15 Workers tests, build, check, lint,
typecheck and quality.

### Settings OAuth state

Blood selects refusal, issue or consumption from two booleans, and supplies
the storage prefix and missing-state error. The host retains the state value,
key coercion and storage. Consumption deletes before the existing expiry
check samples the clock, including on replay and at the expiry boundary.

Against `61294f24`, 2,366 traces matched including coercions, clock order and
injected failures. Thirteen alternating batches of 1,000 successful mocked
calls measured 0.90 → 0.67 µs per call. Four native, 57 Settings Bun and six
Workers tests passed. Build, check, lint, typecheck and quality passed with
the pre-existing `.board/rb-diff.ts` excluded in scratch configuration.

### Conversation reply archives and history

`state_events.blood` shares the 200-entry window and selects archive
deletions, reply candidates, workspace replay outcomes and phase no-ops.
Changed phases still use `canTransition`; turn records still use `turnByID`.
The new calls receive only command codes and scalar observations. The host
keeps maps, sets, strict ID comparisons, text and ordered storage operations.
Eviction reads kind first. Live history reads identity first, rechecks the
selected kind and scans for other output only when the reply is undefined.
The host caches the two Blood outcomes per scan step, never event data.

Against `e788db49`, 526 differential cases matched, including injected
getter and storage exceptions. In 13 alternating batches of 3,000 mocked
reads of a 200-entry log, median time rose from 6.80 to 8.89 µs for the
newest hit and from 9.30 to 9.81 µs for the oldest.

Ten native, 85 Bun and 32 Workers tests passed. Build, check, lint,
typecheck and quality passed with the pre-existing `.board/rb-diff.ts`
excluded by a temporary ESLint config. The event window test no longer
needs a non-null assertion, removing one lint allowance.

### Settings operator import and historical opening (2026-12-26)

The existing `settings_operator_policy` export now specifies the live hold
checks, rejection conditions for retirement and each measured import stage,
amount field pairs, blocker requirements and preview evidence. Historical
opening and observation blockers share the same ordered unsourced/positive
test. The host keeps storage and clock reads lazy, preserves opening object
identity, and performs spread and JS addition before the finite check.
The policy requires no new Wasm parameters or private records.

Against `93b9ff8e`, 874 comparisons over 23 scenarios matched getter, storage
and clock traces, responses, blocker lists and errors, including injected
failures. Successful measured applies took 3.49 µs before and 3.82 µs after
in Bun (median of nine alternating 10,000-call batches after two warmups;
mock storage, snapshot, keys, digest and clock; no response body read).
The committed Wasm grew by 396 bytes to 19,462,407 bytes.

### Conversation command notices

The route ABI now supplies check refusals, steering outcomes, the provider
repair thread pattern, the provider response limit and source failure text.
The host checks native Error identity, compares against the exported canary
channel and applies the pattern locally. It reads the original error again
only when formatting a failed steering response, preserving unpaired UTF-16
surrogates. No callback error text or thread key enters Wasm.

Against `f8a970f6`, 9,456 comparisons matched, including changing thread keys
and injected getter failures. In thirteen alternating batches of 100,000
steering notices, the median increased from 15 to 107 ns per notice; a
repeat under load measured 14 to 164 ns. The integrated build passed 1,732
Blood tests (eight cached), 35 focused Bun tests and 43 Workers tests.
Build, check, lint, typecheck and quality passed with the three unrelated
`.eval.*` snapshots excluded. Constructor and file limits fell by nine lines.

### Workspace publication access

The publication access portal takes a detached credential snapshot, passes
only a blank or nonblank string to Blood and restores the untrimmed value
only on success. Malformed non-null token types use private memory to
preserve decoder refusals. A synthetic marker was present immediately after
a successful call before this change. Both idle and busy paths now pass
the memory check. The module and public ABI are unchanged.

Against `d355baca`, 6,486 comparisons matched including whitespace, lone
surrogates, malformed input and getter failures. Thirteen alternating
batches of 1,000 successful calls measured 1.01 → 1.26 µs per call.
All 26 publication Bun tests, one Slack publish Workers test, typecheck
and quality passed. Quality excluded the pre-existing `.board/rb-diff.ts`.

### Slack destination token projection

For two string tokens, the adapter now replaces the pair with equality
markers on a detached snapshot. The Blood fence still compares the team,
token and bot. Missing or malformed tokens retain the isolated fallback.
The test checks that the input is unchanged and memory excludes the marker
after both paths. All 768 comparisons matched the original direct ABI,
including nulls, malformed fields and lone surrogates. Nine alternating
batches of 20 comparisons measured 1,655 → 5.34 µs for string tokens versus
the isolated implementation. Six Bun and 15 Workers tests passed, along
with typecheck and quality (excluding pre-existing `.board/rb-diff.ts`).
