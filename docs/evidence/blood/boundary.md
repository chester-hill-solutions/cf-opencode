# Boundary costs, batching and early migrations

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](verification.md) · [Next](lifecycle.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 1115–1443.
Results and references to “current” apply to the revisions described below.

- [After the boundary fix](#after-the-boundary-fix)
- [The conversation poll path (batched crossing)](#the-conversation-poll-path-batched-crossing)
- [What changed in the boundary fix](#what-changed-in-the-boundary-fix)
- [Batch of modules added after the boundary fix](#batch-of-modules-added-after-the-boundary-fix)
- [Slack, workspace, evidence, tenancy, forms, settings, recovery, turns](#wave-added-on-2026-12-23-slack-workspace-evidence-tenancy-forms-settings-recovery-turns)
- [Turn-list batching and stdlib DRY](#turn-list-batching-and-stdlib-dry)
- [agent policy, Slack workspace commands, branch grants, workspace checks, setup reports](#wave-added-on-2026-12-23-agent-policy-slack-workspace-commands-branch-grants-workspace-checks-setup-reports)
- [accounting, reservations, GitHub review, turn observation](#wave-added-on-2026-12-23-accounting-reservations-github-review-turn-observation)
- [provider protocol, objective context and authority](#wave-added-on-2026-12-23-provider-protocol-objective-context-and-authority)
- [agent-name quota, scheduler policy](#wave-added-on-2026-12-23-agent-name-quota-scheduler-policy)
- [usage-ledger decisions](#wave-added-on-2026-12-23-usage-ledger-decisions)

## Performance

Measured on 2026-12-22 with Bun 1.4.4 on macOS arm64 (Apple silicon),
comparing each Blood-backed module with the original TypeScript from `git show
HEAD~1:src/<module>.ts`, in the same process, after warm-up. `us/op` is
microseconds per call; smaller is faster. Ratios below `x1` mean Blood is faster.

### After the boundary fix

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `budgetExceeded(5.01, 5)` | 0.014 us | 0.014 us | 0.96x |
| `nextBudgetReset(now)` | 0.051 us | 0.007 us | 0.14x |
| `retryAfterSeconds("3600", 30)` | 0.021 us | 0.098 us | 4.6x |
| `decideContainerLease` | 0.085 us | 0.711 us | 8.3x |
| `queueCapacity("7")` | 0.008 us | 0.014 us | 1.7x |
| `isCapacityRejection` | 0.168 us | 0.317 us | 1.9x |
| `parseCron("*/15 9 * * 1-5")` | 3.964 us | 2.969 us | 0.75x |
| `parseCron(...).matches(date)` | 0.034 us | 0.016 us | 0.47x |
| `internetHostname("API.Example.COM.")` | 0.210 us | 0.325 us | 1.6x |
| `parseInternetPolicy(filtered)` | 0.569 us | 1.854 us | 3.3x |
| `allowsInternetHost` | 1.198 us | 1.870 us | 1.6x |
| `slackActorVerdict` | 0.057 us | 0.474 us | 8.3x |
| `approvalVerdict` | 0.052 us | 0.490 us | 9.4x |
| `evaluateAlerts` | 0.291 us | 2.269 us | 7.8x |
| `recommendModel` | 0.017 us | 0.608 us | 36x |
| `findModel` | 0.047 us | 2.155 us | 46x |
| `groupByProvider` | 0.115 us | 2.724 us | 24x |
| `parseWorkOrder` | 0.237 us | 0.922 us | 3.9x |
| `workOrderPrompt` | 0.130 us | 0.798 us | 6.2x |
| `isSlowSubscriber` | 0.003 us | 0.014 us | 4.4x |
| `formatSse` | 0.053 us | 1.101 us | 21x |
| `turnMessages` (40 messages) | 0.117 us | 29.2 us | 249x |
| `latestAssistantReply` (40 messages) | 0.604 us | 41.4 us | 69x |
| `lastTurnPair` (40 messages) | 0.311 us | 42.7 us | 138x |
| `isSettled` (40 messages) | 0.221 us | 43.3 us | 196x |
| `turnFailure` (40 messages) | 0.329 us | 41.5 us | 126x |
| `durableUsageEvent` | 0.265 us | 3.715 us | 14x |
| `reconcileUsageCost` | 0.142 us | 2.656 us | 19x |
| `parseGitHubReviewEvent` | 0.267 us | 9.263 us | 35x |
| `matchGitHubReview` | 0.093 us | 2.414 us | 26x |
| `safeArchiveMembers` | 0.218 us | 0.223 us | 1.0x |
| `linkStaysInside` | 0.008 us | 0.134 us | 17x |
| `settlementStatus` | 0.026 us | 1.890 us | 73x |
| `constantTimeEqual` | 0.010 us | 0.122 us | 12x |
| `checkedEditText` | 0.066 us | 0.228 us | 3.4x |
| `isTurnModel` | 0.013 us | 0.348 us | 26x |
| `printable` | 0.026 us | 0.093 us | 3.5x |
| `createSseParser` feed | 0.300 us | 1.132 us | 3.8x |

### The conversation poll path (batched crossing)

The conversation poll needs the reply, settlement, failure and latest tool activity
from one message list. Before the fix that was four separate JS->wasm calls, each
re-serialising the list and building a Blood JSON DOM. Now one
`observeTurnMessages` call computes all four in a single pass over a Cursor.

| Messages | TS (4 helpers) | Blood (4 separate calls) | Blood (1 batched call) |
| ---: | ---: | ---: | ---: |
| 40 | 2.2 us | 166.6 us | 54.3 us |
| 80 | 3.8 us | 323.5 us | 113.1 us |
| 200 | 12.5 us | 813.3 us | 286.3 us |
| 500 | 25.0 us | 1954.4 us | 742.7 us |

### What changed in the boundary fix

| Before | After |
| --- | --- |
| Every JSON call built a `std.json.Value` DOM in Blood | `messages`, `models` and `formatSse` read JSON with zero-allocation `std.json.Cursor`; `std.json.Cursor` field order puts scalar query fields before the message array |
| `json_get` cloned the whole object before reading one property | `json_get` uses `get_view` and clones only the matched value; `messages` compares `type`/`id` on raw bytes |
| `cron.matches` re-parsed the expression string on every date check | `cron_parse` returns month/day/week bit masks; `matches` passes scalars only |
| `models` re-stringified the static catalogue on every call | The catalogue JSON is cached once in TypeScript; Blood reads it with Cursor |
| The poll made four Blood calls (reply, settled, failure, tool activity) | One `messages_observe` Blood call returns all four |
| `formatSse` parsed and re-encoded the event JSON | Cursor reads the wrapper and reuses the original event JSON bytes as `data` |

Across the optimization passes (first DOM-based port -> final):

- `cron matches`: 1.258 us -> 0.016 us
- `recommendModel` / `findModel` / `groupByProvider`: 6.217 / 8.186 / 9.216 us -> 0.608 / 2.155 / 2.724 us
- `evaluateAlerts`: 8.536 us -> 2.269 us
- `durableUsageEvent`: 10.410 us -> 3.715 us
- `parseGitHubReviewEvent`: 32.702 us -> 9.263 us
- `turnMessages` (40 messages): 62.591 us -> 29.248 us
- 40-message poll path: 4 separate Blood helpers 166.6 us -> 1 batched Blood call 54.3 us
- 500-message poll path: 4 separate Blood helpers 1954.4 us -> 1 batched Blood call 742.7 us

### Batch of modules added after the boundary fix

Same method (warmed, same process, Blood via wasm vs original TS from `HEAD`):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `parseOperatorReconciliationProposal` | 1.461 us | 15.083 us | 10.3x |
| `canonicalOperatorReconciliationProposal` | 0.731 us | 9.853 us | 13.5x |
| `canonicalOperatorQuiescenceProof` | 0.197 us | 1.434 us | 7.3x |
| operator key builders | 0.154 us | 1.179 us | 7.7x |
| `parseTriage` | 1.096 us | 5.719 us | 5.2x |
| `verifySections` | 0.142 us | 1.690 us | 11.9x |
| `renderTriageComment` | 0.789 us | 3.378 us | 4.3x |
| `shouldSuggest` | 0.009 us | 1.424 us | 161x |
| `priorityVariables` | 0.055 us | 2.296 us | 42x |
| `prepareSlackReplySegments` (small) | 0.480 us | 1.585 us | 3.3x |
| `prepareSlackReplySegments` (fenced ~7 KB) | 14.136 us | 71.770 us | 5.1x |
| `prepareSlackReplySegments` (wide ~12 KB) | 15.453 us | 125.872 us | 8.2x |
| `isRetryableTurnFailure` | 0.403 us | 1.109 us | 2.8x |
| `turnRetryReason` | 0.028 us | 0.431 us | 15.5x |
| `turnRetryDelay` | 0.008 us | 0.013 us | 1.7x |
| `turnRetryStatus` | 0.048 us | 1.507 us | 31.5x |

### Wave added on 2026-12-23 (Slack, workspace, evidence, tenancy, forms, settings, recovery, turns)

Same method: warmed, same process, Blood via wasm versus the original TypeScript
from `git archive HEAD` (the fork commit before this wave). Outputs were compared
with deep equality; JSON-serialized outputs match exactly. The only raw-object
differences were `newTurn`'s random UUID (expected) and own `undefined`
properties that JSON omits (for example `turnID: undefined` after a terminal
turn and absent optional question fields). Ratios above 1 mean Blood is slower;
the absolute cost is the wasm JSON boundary.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `parseSlackCommand` | 0.150 us | 0.560 us | 3.73x |
| `cleanArg` | 0.088 us | 0.239 us | 2.70x |
| `relativeTime` | 0.025 us | 0.666 us | 26.72x |
| `modelSuggestions` | 0.351 us | 4.934 us | 14.04x |
| `formatModelList` | 1.615 us | 5.740 us | 3.55x |
| `formatSessionList` | 1.926 us | 7.345 us | 3.81x |
| `resolveSessionChoice` | 0.099 us | 3.521 us | 35.72x |
| `assessObjectiveEvidence` (stale + recheck) | 2.885 us | 20.021 us | 6.94x |
| `workTurnPath` | 0.304 us | 0.441 us | 1.45x |
| `workTurnURL` | 0.604 us | 0.787 us | 1.30x |
| `readWorkTurnLink` | 0.459 us | 0.567 us | 1.23x |
| `limitFor` (matched path) | 0.059 us | 0.322 us | 5.46x |
| `limitFor` (default path) | 0.168 us | 0.204 us | 1.21x |
| `parsePublicationRequest` | 3.763 us | 6.050 us | 1.61x |
| `repositoryIdentity` | 0.031 us | 0.685 us | 22.14x |
| `parseWorkspaceRepositorySelection` | 0.387 us | 2.610 us | 6.74x |
| `parseWorkspaceRepositoryBinding` | 0.532 us | 7.060 us | 13.27x |
| `validateSettings` | 0.481 us | 15.711 us | 32.66x |
| `normalizeSettings` | 0.115 us | 17.465 us | 151.82x |
| `attachConnections` | 0.648 us | 13.084 us | 20.20x |
| `describeForm` | 2.922 us | 6.086 us | 2.08x |
| `formButtons` | 0.222 us | 6.638 us | 29.85x |
| `parseFormAnswer` (single field) | 0.300 us | 5.667 us | 18.88x |
| `parseFormAnswer` (multi-field) | 0.517 us | 5.374 us | 10.40x |
| `buildPermissionRules` | 1.541 us | 10.458 us | 6.78x |
| `composeReviewEvidence` | 7.779 us | 24.304 us | 3.12x |
| `formatReviewEvidenceComment` | 2.660 us | 25.828 us | 9.71x |
| `conversationKey` | 0.037 us | 1.346 us | 36.07x |
| `parseConversationKey` | 0.095 us | 0.713 us | 7.51x |
| `selectAgents` | 0.288 us | 3.459 us | 12.02x |
| `parseWorkspaceCheckRequest` | 1.115 us | 6.431 us | 5.77x |
| `parseWorkspaceCheckIntent` | 2.636 us | 18.474 us | 7.01x |
| `parseWorkspaceCheckLocalReceipt` | 4.573 us | 46.650 us | 10.20x |
| `formatWorkspaceReviewSummary` | 19.566 us | 58.250 us | 2.98x |
| `workspaceReviewSummaryFilename` | 0.058 us | 0.676 us | 11.72x |
| `statusDocument` | 0.273 us | 0.502 us | 1.84x |
| `isTerminalTurn` | 0.014 us | 0.319 us | 22.27x |
| `retainTurns` | 0.953 us | 9.573 us | 10.05x |
| `publicTurn` | 0.602 us | 8.715 us | 14.48x |
| `waitingKey` | 0.086 us | 5.283 us | 61.39x |
| `transitionedTurn` | 0.229 us | 14.032 us | 61.32x |
| `hasInterruptionEvidence` | 0.025 us | 6.167 us | 251.18x |
| `projectQuestions` | 0.727 us | 13.091 us | 17.99x |
| `turnProgress` | 0.270 us | 7.565 us | 28.03x |
| `conversationProgress` | 4.595 us | 8.941 us | 1.95x |
| `recoveryRequest` | 0.135 us | 1.419 us | 10.53x |
| `recoveryQueueSummary` | 0.072 us | 3.137 us | 43.46x |
| `classifyRecovery` | 0.174 us | 4.332 us | 24.86x |
| `parseCommitRequest` | 0.996 us | 3.144 us | 3.16x |
| `parseRuntimeUpgradePending` | 0.560 us | 13.305 us | 23.74x |

`prepareSlackFormAnswer` and other non-listed helpers follow the same boundary cost. The
slowest measured new call is `formatWorkspaceReviewSummary` at about 58 us;
most calls are 0.2–20 us.

### Turn-list batching and stdlib DRY

`turnList` originally performed a `reconcileLostQueueTurn` and `publicTurn` Blood call
for every listed turn, each serializing the whole conversation state. It now makes
one `turn_list_view` Blood call that returns progress plus projected turns, and
`public_turn` builds its top-level JSON through `std.json.ObjectBuilder` instead of
re-copying the growing object for every field.

Measured median of 9 trials, warmed, Bun 1.4.4:

| `turnList` size | Pre-Blood TS (16459bc5) | First per-turn Blood port | Batched final Blood |
| --- | ---: | ---: | ---: |
| 5 turns | 16.5 us | 187.9 us (single trial) | 84.2 us |
| 20 turns | 19.5 us | 899.8 us (single trial) | 168.3 us |
| 50 turns | 14.8 us | 1,595.9 us (single trial) | 246.5 us |

The batched projection is 6.5–7.5x faster than the first Blood port, with identical
JSON output at every size. It remains 5–17x slower than in-process TypeScript
because each Blood call still parses the state JSON; the absolute cost is about
0.25 ms for a 50-turn state.

The DRY refactor that replaced local hex/form-urlencoded helpers with Blood stdlib
helpers also improved the affected paths (final wasm vs pre-DRY commit `f6ab7bc7`,
warmed, same process):

| Operation | Before DRY | After DRY | Improvement |
| --- | ---: | ---: | ---: |
| `parseInteractionBody` (form decode) | 2.694 us | 1.806 us | 1.49x |
| `safeDecode` (hex table) | 0.363 us | 0.315 us | 1.15x |
| `relativeTime` (`std.f64.round`) | 0.763 us | 0.641 us | 1.19x |
| `workspaceControlEventKey` (`std.enc`) | 0.589 us | 0.560 us | 1.05x |

Upstream Blood stdlib helpers reused instead of local copies: `std.enc.HEX_VALUES`,
`std.enc.hex_nibble`, `std.enc.is_lower_hex_byte`, `std.enc.hex_digit_upper`,
`std.enc.push_percent_decode_form_lossy`, `std.text.is_ascii_hexdigit`,
`std.f64.round`, `std.url.encode_form`, `std.crypto.sha256`/`std.enc.hex_32`
(recovery snapshot IDs, covered by known-digest tests), and `std.utf16`.

Packageable/upstream candidates still app-local: JS `Number()` parsing and
ECMAScript `Number::toString` formatting in `slack_forms.blood`; Unicode Cc/Cf
classification in `repository_inspection.blood`; generic JSON helpers now in
`abi.blood` (`json_get`, `number_as_f64`, `json_truthy`, `hex_value_any_case`,
`hex_value_lower`). No shared CHS package currently provides Blood/wasm ABI
helpers; the packageable boundary is the Blood standard library.

### Wave added on 2026-12-23 (agent policy, Slack workspace commands, branch grants, workspace checks, setup reports)

Same method: warmed, same process, Blood via wasm versus the original TypeScript
from `git archive HEAD` (the fork commit before this wave). Outputs were compared
with deep equality; JSON-serialized outputs match exactly. Ratios above 1 mean
Blood is slower; the absolute cost is the wasm JSON boundary.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `defaultSettings` | 0.084 us | 9.399 us | 112.42x |
| `withAgentBounds` | 0.235 us | 33.223 us | 141.12x |
| `withOperatorBounds` | 0.595 us | 49.840 us | 83.71x |
| `parseOwnerPolicy` | 1.034 us | 8.106 us | 7.84x |
| `changedPolicy` | 0.298 us | 6.172 us | 20.74x |
| `decodeSlackCommandEntities` | 0.191 us | 0.785 us | 4.10x |
| `workspaceProjectSetupInventory` | 12.055 us | 4.528 us | 0.38x |
| `isWorkspaceProjectSetupArgv` | 0.247 us | 0.808 us | 3.27x |
| `sameProjectSetupInventory` | 0.044 us | 1.640 us | 36.84x |
| `isWorkspaceOfflineSetup` | 0.058 us | 0.554 us | 9.47x |
| `branchScope` | 55.814 us | 19.176 us | 0.34x |

The larger JSON documents (settings, agent bounds, project setup inventory) pay
the expected serde-style boundary cost; the inventory sort and `branchScope`
SHA-256 are about 2.6–2.9x faster inside Blood than the JavaScript sort and
WebCrypto paths. The less frequent calls stay well below 0.1 ms per call.

### Wave added on 2026-12-23 (accounting, reservations, GitHub review, turn observation)

Same method: warmed, same process, Blood via wasm versus the original TypeScript
from `git archive HEAD` (the fork commit before this wave). Outputs matched with
deep equality. Ratios above 1 mean Blood is slower; the absolute cost is the
wasm JSON boundary.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `projectTurnObservation` | 0.165 us | 6.818 us | 41.45x |
| `assertAccountingPolicy` (healthy) | 0.242 us | 4.741 us | 19.57x |
| `parseGitHubReviewProviderConfig` | 0.393 us | 3.766 us | 9.58x |
| `gitHubReviewUsageCost` | 0.234 us | 3.838 us | 16.39x |
| `parseReserveUsageInput` | 0.124 us | 1.232 us | 9.90x |
| `positiveUsageAmount` | 0.044 us | 0.662 us | 15.16x |
| `reservationRetirementKey` | 0.115 us | 1.203 us | 10.50x |

The full reservation flow now crosses the ABI three times (prior, rows,
final), preserving the storage read order and list-cap checks while keeping
decisions in Blood. These are low-frequency paths; the largest measured call is
`projectTurnObservation` at under 7 us.

### Wave added on 2026-12-23 (provider protocol, objective context and authority)

Same method: warmed, same process, Blood via wasm versus the original TypeScript
from `git archive HEAD` (the fork commit before this wave). Outputs matched with
deep equality. Ratios above 1 mean Blood is slower; the absolute cost is the
wasm JSON boundary.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `responseMessages` | 0.167 us | 5.562 us | 33.22x |
| `completeHistory` | 0.181 us | 6.006 us | 33.23x |
| `agentPrompt` | 0.228 us | 3.451 us | 15.11x |
| `validTimeline` | 0.145 us | 1.504 us | 10.40x |
| `objectiveMessageDigest` | 31.535 us | 17.446 us | 0.55x |
| `exceedsObjectiveBudget` | 0.045 us | 0.193 us | 4.29x |
| `decideObjectiveAuthority` | 194.910 us | 188.292 us | 0.97x |

The objective decision path remains a single asynchronous call path around the
same branch/fingerprint work, with pure reasons and budget rules in Blood; the
mailbox digest avoids WebCrypto setup overhead inside Blood and is about 1.8x
faster.

### Wave added on 2026-12-23 (agent-name quota, scheduler policy)

These two TypeScript modules could not be imported in a Bun benchmark because
the old scheduler pulls `cloudflare:workers` telemetry and the old quota route
pulls Worker/DO host types at module load. The Blood calls were measured directly
against the same wasm module (warmed, 2,000 iterations):

| Operation | Blood via wasm |
| --- | ---: |
| `agentNameQuotaView` | 17.890 us |
| `agentNameQuotaMutate` | 12.418 us |
| `jobFailureReason` | 4.530 us |
| `schedulerObservationRetry` | 3.260 us |
| `schedulerOwnedWork` | 7.659 us |
| `schedulerNeedsObservation` | 2.440 us |
| `schedulerObservationHasWork` | 1.901 us |

All are low-frequency decision calls well below 0.02 ms. The pure paths are now
importable without hosting them on a Worker.

### Wave added on 2026-12-23 (usage-ledger decisions)

Same method: warmed, same process, Blood via wasm versus the original TypeScript
from `git archive HEAD` (the fork commit before this wave). Outputs matched with
deep equality. Ratios above 1 mean Blood is slower; the absolute cost is the
wasm JSON boundary.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `validUsageDate` | 1.242 us | 1.915 us | 1.54x |
| `highWaterUsage` | 0.190 us | 2.666 us | 14.04x |
| `usageCutoverReceiptKey` | 0.036 us | 0.428 us | 11.84x |
| `usageActualKey` | 1.299 us | 1.040 us | 0.80x |

The hot sourced-usage path now keeps all conflict, coverage and aggregate
decisions in Blood; the wrapper still owns the storage reads and bounded list
checks in their original order.
