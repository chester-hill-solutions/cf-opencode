# Mailbox, provider, session and native writer

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](boundary.md) · [Next](turns.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 1444–1734.
Results and references to “current” apply to the revisions described below.

- [objective mailbox decisions](#wave-added-on-2026-12-24-objective-mailbox-decisions)
- [provider request normalization](#wave-added-on-2026-12-24-provider-request-normalization)
- [provider reply and stream construction](#wave-added-on-2026-12-24-provider-reply-and-stream-construction)
- [conversation-usage replay decisions](#wave-added-on-2026-12-24-conversation-usage-replay-decisions)
- [ledger cutover snapshot assembly](#wave-added-on-2026-12-24-ledger-cutover-snapshot-assembly)
- [conversation session lifecycle decisions](#wave-added-on-2026-12-24-conversation-session-lifecycle-decisions)
- [conversation cleanup-usage decisions](#wave-added-on-2026-12-24-conversation-cleanup-usage-decisions)
- [idle-close policy](#wave-added-on-2026-12-24-idle-close-policy)
- [final-reply outbox decisions](#wave-added-on-2026-12-24-final-reply-outbox-decisions)
- [native execution usage decisions](#wave-added-on-2026-12-24-native-execution-usage-decisions)
- [native-writer settlement decisions](#wave-added-on-2026-12-24-native-writer-settlement-decisions)
- [TurnNativeWriter state machine](#wave-added-on-2026-12-24-turnnativewriter-state-machine)
- [Stow native-writer host decisions](#wave-added-on-2026-12-24-stow-native-writer-host-decisions)
- [native-writer proof-store validation](#wave-added-on-2026-12-24-native-writer-proof-store-validation)
- [recovery and missing-session decisions](#wave-added-on-2026-12-24-recovery-and-missing-session-decisions)
- [native-check grant and admission decisions](#wave-added-on-2026-12-24-native-check-grant-and-admission-decisions)

## Migration notes

### Wave added on 2026-12-24 (objective mailbox decisions)

The old mailbox module is coupled to Durable Object/Worker host types, so the
Blood calls were measured directly against the wasm module (warmed, 2,000
iterations):

| Operation | Blood via wasm |
| --- | ---: |
| `objectiveMailboxReceipt` | 27.785 us |
| `objectiveMailboxAccess` | 4.112 us |
| `objectiveMailboxAccept` | 15.294 us |
| `objectiveMailboxDeliverPrecheck` | 7.038 us |
| `objectiveMailboxDeliverApply` | 8.928 us |
| `objectiveMailboxIncorporate` | 9.282 us |

All mailbox operations stay below 0.03 ms; the class still owns transactions,
authorization callbacks, zod validation and digest hashing.

### Wave added on 2026-12-24 (provider request normalization)

Same method: warmed, same process, Blood via wasm versus the original TypeScript
from `git archive HEAD` (the fork commit before this wave). Outputs matched with
deep equality.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `normalizeProviderRequest` (chat model) | 9.670 us | 11.825 us | 1.22x |

The normalization path remains a single low-cost cross; zod parsing, request
size limits, Response errors and replay/stream replies stay in TypeScript.

### Wave added on 2026-12-24 (provider reply and stream construction)

Same method: warmed, same process, Blood via wasm versus the original TypeScript
from `git archive HEAD` (the fork commit before this wave). Status, headers and
body text matched for JSON and streaming replies.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `serializeProviderReply` (Responses JSON) | 2.763 us | 10.530 us | 3.81x |

Chat completion and sequenced Responses event streams are constructed in Blood;
the response-body text is byte-identical. The wrapper still owns Response
headers/status and network transport.

### Wave added on 2026-12-24 (conversation-usage replay decisions)

The old usage module is coupled to the OpenCode client/store/settings host, so
the Blood calls were measured directly against the wasm module (warmed, 2,000
iterations):

| Operation | Blood via wasm |
| --- | ---: |
| `usageExecutionTerminal` | 9.634 us |
| `usageReplayPlan` | 23.535 us |
| `usageCursorDecision` | 6.523 us |
| `usageTerminalProof` | 2.978 us |

All replay decisions stay below 0.025 ms; the class still owns network/log
iteration, storage patches, report requests and error classes.

### Wave added on 2026-12-24 (ledger cutover snapshot assembly)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD` using an identical mock transaction and fixed clock; the
returned snapshot (rows, blockers, legacy rows, holds and snapshot ID) matched
exactly.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `readUsageCutoverSnapshot` | 50.282 us | 55.739 us | 1.11x |

Row filtering/normalization, blocker and legacy-row projection, and reservation
hold validation/assembly now run in Blood; storage scans, canonical snapshot
hash input and SHA-256 stay in TypeScript.

### Wave added on 2026-12-24 (conversation session lifecycle decisions)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD`; returned sessions, titles, model calls, state patches and
created-session calls matched exactly.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `parseModelRef` | 0.202 us | 1.530 us | 7.57x |
| `ConversationSessions.ensure` (new session) | 3.839 us | 4.732 us | 1.23x |
| `ConversationSessions.ensure` (reused session) | 1.500 us | 2.425 us | 1.62x |

Model planning/validation, title normalization, session lookup classification,
retention gating, baseline selection and replacement reset projection now run in
Blood; OpenCode HTTP calls, storage patches and logging stay in TypeScript. The
largest relative regression is the tiny model-reference parser (about 1.3 us
added per call); full `ensure` paths stay under 5 us with mocks.

### Wave added on 2026-12-24 (conversation cleanup-usage decisions)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD` with identical mocked usage/store dependencies; response
status and body, state patches, cleanup calls and telemetry matches matched
exactly.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `withCleanupUsage` (replay succeeds) | 1.658 us | 5.170 us | 3.12x |
| `withCleanupUsage` (session missing) | 3.501 us | 6.167 us | 1.76x |
| `withCleanupUsage` (replay failure) | 1.970 us | 5.965 us | 3.03x |
| `withCleanupUsage` (nonterminal execution) | 2.222 us | 6.689 us | 3.01x |

Replay planning, nonterminal execution detection and error response selection
now run in Blood; serialized usage access, storage patches, telemetry and the
exclusive cleanup callback stay in TypeScript. The path crosses the wasm
boundary twice, keeping each mocked cleanup under 7 us.

### Wave added on 2026-12-24 (idle-close policy)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD`; parse results, ineligibility reasons and the touched idle
record matched exactly.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `parseIdleCloseMs` | 0.064 us | 2.662 us | 41.38x |
| `ineligibleReason` | 0.013 us | 1.576 us | 125.68x |
| `ConversationIdleClose.touch` (mocked) | 5.329 us | 7.709 us | 1.45x |

Deployment parsing, state eligibility and deadline capping now run in Blood;
random UUID generation, storage transactions, job scheduling and runtime
orchestration stay in TypeScript. The first two functions are called only at
construction/close gates and were sub-0.1 us in TypeScript, so their large
ratios are fixed wasm crossings of about 1.5–2.7 us; the repeated `touch` path
stays under 8 us.

### Wave added on 2026-12-24 (final-reply outbox decisions)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD`; validation outcomes matched for 59 valid/invalid legacy,
prepared and malformed rows.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `ConversationFinalReplies.hasPending` (legacy row) | 1.398 us | 4.888 us | 3.50x |
| `ConversationFinalReplies.hasPending` (prepared row) | 1.451 us | 5.454 us | 3.76x |

Outbox validation, payload selection (including existing Blood segmentation),
source/owner fences and retry backoff now run in Blood; storage transactions,
hashing, Slack sends and the delivery loop stay in TypeScript. The measured
row path includes the mocked asynchronous storage read and stays under 6 us.

### Wave added on 2026-12-24 (native execution usage decisions)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD` with identical in-memory storage; record/get/getMany/charge
results, error messages, stored rows and write counts matched across the
differential scenario.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `NativeExecutionUsage.record` | 9.428 us | 25.998 us | 2.76x |
| `NativeExecutionUsage.get` | 4.616 us | 9.053 us | 1.96x |
| `NativeExecutionUsage.getMany` | 6.296 us | 11.562 us | 1.84x |
| `NativeExecutionUsage.charge` | 4.366 us | 13.502 us | 3.09x |
| `nativeExecutionCharge` | 0.102 us | 2.355 us | 23.05x |

Validation, merge/immutability, summary reads, dedupe and pricing now run in
Blood; storage transactions, batch reads and key formatting stay in TypeScript.
Record and charge cross the boundary twice; the tiny pure charge classifier was
0.1 us in TypeScript, so its large ratio is an absolute 2.3 us crossing.

### Wave added on 2026-12-24 (native-writer settlement decisions)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD`; intent digests, proof validation outcomes and errors,
measured samples, publish/discard payloads and Stow receipt classifications
matched across the differential scenarios.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `nativeWriterIntentSHA256` | 11.102 us | 17.173 us | 1.55x |
| `validateNativeWriterProof` | 8.256 us | 28.743 us | 3.48x |
| `nativeWriterUsageSample` | 7.599 us | 29.051 us | 3.82x |
| `settleNativeWriterProof` (publish) | 7.995 us | 35.472 us | 4.44x |
| `inspectNativeWriterSettlement` | 6.618 us | 33.583 us | 5.07x |

Intent hashing (including SHA-256), proof/edit validation, timing checks,
payload selection and receipt classification now run in Blood; Stow HTTP I/O,
`Uint8Array` materialization and orchestration stay in TypeScript. The proof
paths cross the wasm boundary multiple times (intent digest plus proof/edit
validation), staying under 36 us with the fixture.

### Wave added on 2026-12-24 (TurnNativeWriter state machine)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD` with identical mocked storage/options; unresolved-job
classification, claim outcomes/errors, stored row mutations and handoff fences
matched across the differential scenarios.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `hasUnresolvedJob` | 1.777 us | 8.602 us | 4.84x |
| `claim` (prepared handoff) | 4.164 us | 8.637 us | 2.07x |
| `handoffReady` | 0.682 us | 3.312 us | 4.86x |

Identity/handoff validation, handoff transitions/fences, claim decisions, pinned
row classification, stopped decisions and observation/result projection now run
in Blood; storage I/O, host dispatch/settle and grant checks stay in TypeScript.
The mocked paths stay under 9 us with two wasm crossings on the unresolved and
claim paths.

### Wave added on 2026-12-24 (Stow native-writer host decisions)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD` with identical mocked storage/options; config rejection,
start writes and cancellation outcomes matched across the differential
scenarios.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `StowNativeWriterHost.start` | 3.146 us | 3.682 us | 1.17x |
| `StowNativeWriterHost.cancelUnissued` | 3.314 us | 8.415 us | 2.54x |

Config/nonce/claim/machine validation, reservation/owner parsing, proof-row
classification, cancellation fences and settle gates now run in Blood; storage
transactions, Stow HTTP calls, snapshot verification and proof persistence stay
in TypeScript. `start` adds one config validation crossing; cancellation crosses
for claim and post-response checks.

### Wave added on 2026-12-24 (native-writer proof-store validation)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD` with identical in-memory storage; round-trip, cross-request,
bad-size, bad-request and oversized outcomes matched.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `readNativeWriterProof` | 38.188 us | 43.810 us | 1.15x |
| `saveNativeWriterProof` | 40.929 us | 37.673 us | 0.92x |

Reference validation now runs in Blood; chunk storage I/O, JSON serialization,
SHA-256, base64 and UTF-8/JSON codecs stay in TypeScript. Crypto and chunk work
dominate both paths, so the single validation crossing adds only a few
microseconds.

### Wave added on 2026-12-24 (recovery and missing-session decisions)

These modules depend on Worker-only telemetry imports in the original
TypeScript, so direct old/new micro-benchmarking under Bun was not possible;
behaviour is covered by the existing session-recovery integration tests and
the new Blood regression suite. Direct warmed wasm timings (2,000 iterations):

| Operation | Blood via wasm |
| --- | ---: |
| `recoveryOrphanFreeState` | 26.452 us |
| `recoveryMissingSessionPlan` | 22.183 us |
| `recoveryMissingSessionReport` | 5.974 us |
| `recoveryMissingSessionConstants` | 2.225 us |

Orphan projection, pending/permission filtering, settlement clear-operation
planning, public messages and report selection now run in Blood; storage
patches/transitions, runtime stop, lease release, logging and event emission stay
in TypeScript.

### Wave added on 2026-12-24 (native-check grant and admission decisions)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD` with identical mocked storage/store/source dependencies and
a fixed clock. A 36-step differential scenario (reserve, replay, admission
lookup, pin, command, write grant, publication assertions, revocation, expiry
boundary, unavailable-writer and bad-admission failures) and 14 parser cases
matched exactly, including stored grant field order, error messages and frozen
path arrays.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `parseNativeCheckGrant` | 0.612 us | 2.012 us | 3.29x |
| `hasAdmissionGrant` | 0.223 us | 5.469 us | 24.48x |
| `pinnedRequestID` | 0.271 us | 5.192 us | 19.19x |
| `reserveAdmission` (replay) | 9.807 us | 19.687 us | 2.01x |
| `command` (pinned) | 15.778 us | 31.126 us | 1.97x |
| `writeGrant` (pinned) | 17.114 us | 32.410 us | 1.89x |
| `assertPublication` | 3.766 us | 20.382 us | 5.41x |
| `assertWritePublication` | 4.952 us | 23.115 us | 4.67x |
| `revoke` (already stamped) | 0.895 us | 5.542 us | 6.19x |

Grant parsing, stored-path canonicality, admission/replay matching, scope
assertions, pin/owner/authority fences and revocation decisions now run in
Blood; storage transactions, clocks, repository receipt validators, source head
I/O and the denied-error class stay in TypeScript. The tiny read-only checks
cross the wasm boundary two or three times and stay around 5–6 us; the full
command/write/publication paths cross more times and stay around 20–33 us with
the mocked fixture.
