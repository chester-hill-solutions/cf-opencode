# Settlement visibility for a completed turn

> **Design and local verification.** The [master plan](../roadmap.md#dispatch-friction) owns current status, sequencing and acceptance.

The check record below describes the historical working tree based on
`14a4229`. The December 3 hosted rehearsal verified fresh tool activity past
the observation threshold and recovery from withheld terminal usage evidence
and a lost Settings acknowledgement. [Hosted verification](../roadmap.md#hosted-148-verification).

The hosted Slack follow-up observed the oversized fallback and the successor
settling in the same session. The later Markdown delivery change persists
segments before hold release and tracks acknowledgements in the delivery job.
[Hosted Slack receipt](../evidence/workspace-slack-hosted-2026-12-03.md#oversized-final-reply-and-queued-successor) ·
[Delivery contract and rollout](../roadmap.md#slack-delivery-settlement).

An operator saw a delivered, verified Git tree while the exact turn still reported `running`, the successor stayed queued, and the service repeated “terminal assistant usage is not acknowledged in the durable log”. The conversation alternated between idle and settling, and a snapshot-guarded retry returned `202` but the condition recurred.

## 1. What the code does today

| Step | Where | Behaviour |
| --- | --- | --- |
| Observe a terminal assistant step | [`pumpOnce`](../../src/conversation/turn-execution.ts#L244) | Fetches the session context and calls `isSettled`. |
| Settle | [`settleTurn`](../../src/conversation/turn-execution.ts#L403) | Requires a terminal assistant with a readable cost, then replays the durable log and *refuses to finish the turn* until the log proves the terminal usage. |
| Prove the log | [`replayLogLocked`](../../src/conversation/usage.ts#L188) | Throws `terminal assistant usage is not acknowledged in the durable log` ([line 303](../../src/conversation/usage.ts#L303)) when `usageTerminal` and the execution fences cannot be reconciled. |
| Pause | [`pauseSettlement`](../../src/conversation/turn-execution.ts#L329) | Writes `settlementError`, schedules another `turn:observe`, and keeps the dispatched reservation. |
| Close a hopeless turn | [`closeStalledSettlement`](../../src/conversation/turn-execution.ts#L369) | After one hour it sets `phase: idle` and `closedTurn.reason: settlement_expired`, but leaves the turn record `running` and the hold in place. |
| Project status | [`turnProgress`](../../src/work-progress.ts#L70), [`publicTurn`](../../src/turns.ts#L229), [`turnList`](../../src/conversation/turn-list.ts#L22) | A non-terminal turn reports `running` with `observedAt` near its start; accounting already distinguishes `held` from `settled`. |

So two facts are missing from every caller-facing surface:

1. The turn's output finished, independently of whether usage was acknowledged.
2. Whether settlement is progressing, retrying, exhausted, or nothing will retry.

The lifecycle invariant that a turn becomes terminal only after accounting is deliberate. This plan keeps it in the stored record and adds a durable completion receipt plus a projected state, rather than weakening settlement.

## 2. Goals and non-goals

**Goals**

- Record durable completion evidence when terminal output is observed, before and independently of the usage acknowledgment.
- Report the turn as completed (or failed) with its own `finishedAt` while `accounting.state` remains `held`.
- Report a settlement state of `progressing`, `retrying`, or `needs_operator`, with the next retry time and a bounded reason.
- Keep the reservation held while usage is unconfirmed, and keep the successor's queue status separate.
- Make retries collect evidence without resending the prompt.
- Keep the natural close after the stall ceiling from leaving a turn `running` forever.

**Non-goals**

- Changing the durable-log proof or the acknowledgment condition itself. That is a separate investigation of why the hosted runtime produced the shape; this slice must report it honestly either way.
- Releasing a reservation without acknowledged usage.
- The original settlement slice deferred tool activity for a live turn. The local follow-up is recorded in §7.
- Work UI changes. The UI has its own focused session; this plan exposes data on the HTTP/turn surfaces and the shared label module.
- Any deploy or hosted qualification.

## 3. Data model

Add two optional records to [`ConversationState`](../../src/conversation-state.ts). Both are bounded, contain no prompt text or identifiers beyond the turn and session, and are safe for `STATE_METADATA_FIELDS` consumers because they are new top-level fields rather than unknown keys inside an existing record.

```ts
/** Durable proof that the current turn's output finished, recorded before accounting. */
turnCompletion?: {
  turnID: string
  sessionID?: string
  at: number
  outcome: "completed" | "failed"
  /** Terminal assistant message id; omitted for an idle provider error. */
  assistantMessageID?: string
}

/** Retry evidence for a dispatched turn whose usage is not yet acknowledged. */
settlementProgress?: {
  pausedAt: number
  lastAttemptAt: number
  attempts: number
  /** The scheduled observation; absent or exhausted means nothing will retry. */
  nextRetryAt?: number
  exhausted?: true
}
```

`turnCompletion` is written by `settleTurn` before the usage branch. It is keyed by `turnID` so a later turn cannot inherit it, and it is idempotent: write only when the record is absent or names a different turn or terminal message.

`settlementProgress` is written in the same transaction as the `turn:observe` schedule in `pauseSettlement`. `pausedAt` is set once per reservation, `lastAttemptAt` and `attempts` move on every pause, and `nextRetryAt` mirrors the delay actually scheduled (`POLL_MS` or `PAUSED_SETTLEMENT_POLL_MS`).

## 4. Settlement status projection

Add one pure function to [`src/work-progress.ts`](../../src/work-progress.ts) so HTTP, turn status, Slack and the UI share one rule:

```ts
export type SettlementState = "progressing" | "retrying" | "needs_operator"
export interface SettlementStatus {
  state: SettlementState
  reason: string
  attempts: number
  pausedAt: number | null
  lastAttemptAt: number | null
  nextRetryAt: number | null
  hold: boolean
}
export function settlementStatus(state: ConversationState, now?: number): SettlementStatus | null
```

Rules:

| Condition | State |
| --- | --- |
| No `settlementError` | `null` (settled or never paused) |
| `settlementProgress.exhausted` | `needs_operator` |
| `closedTurn` present while paused | `needs_operator` (nothing polls a closed turn) |
| Paused less than `PAUSED_SETTLEMENT_BACKOFF_AFTER_MS` (20 min) and a retry is scheduled | `progressing` |
| Otherwise | `retrying` |

`hold` is `Boolean(state.budgetReservation)`. `reason` is `state.settlementError`, already bounded at the write sites, and is not re-truncated here.

The state is deliberately time-based, not attempt-based: the fast cadence is two seconds, so counting attempts would either exhaust the budget in seconds or never. The honest question a caller asks is “is something still going to happen?”, and the schedule answers it.

## 5. Caller-facing changes

| Surface | Change |
| --- | --- |
| [`publicTurn`](../../src/turns.ts#L229) | Accept `completion?: { at: number; outcome: "completed" \| "failed" }` in its options. When the stored turn is not terminal, report `state: completion.outcome` and `finishedAt` from `completion.at`. `accounting.state` stays `held` through the existing reservation match, so one response says “completed, accounting held”. |
| [`turnList`](../../src/conversation/turn-list.ts#L22) | Pass the completion evidence for the active turn and add `settlement: settlementStatus(state)`. The successor stays separate through the existing `queueDepth`, per-turn `queuePosition` and `activeTurnID`; the operator recovery summary is not copied onto this public surface. |
| [`turnStatusReceipt`](../../src/conversation/turn-replies.ts#L201) | Add `settlement` beside `progress`, `attention` and `accounting`, so an exact-turn read answers “done?” and “is accounting moving?” separately. It is non-null only for the turn that owns the active reservation. |
| [`turnProgress`](../../src/work-progress.ts#L70) | When `turnCompletion` names this turn and the record is not terminal, return a new kind `completed_unsettled` (or `failed_unsettled`), with `observedAt` = completion time. Add labels: “Turn completed; usage settlement pending” and “Turn ended with an error; usage settlement pending”. |
| [`turnAttention`](../../src/work-progress.ts#L97) | Return `settlement` for a turn that is terminal-by-projection while it still owns the active reservation and `settlementError` is set. It currently returns `null` for every terminal turn. |
| Slack [`workStatusLines`](../../src/slack-commands.ts#L450) | Append one line from `settlement`: `Settlement: retrying — next check <time>` or `Settlement needs an operator; the usage hold remains.` Keep the existing bounded `Settlement error` line for the reason. |

`conversationProgress` returns the same `settlement` value so the Work snapshot (already spread from `turnList`) carries it without a second computation.

## 6. Lifecycle changes

1. **Record completion first.** In `settleTurn`, after `advance("settling")` and the terminal-assistant computation, write `turnCompletion` before the `hasTerminalUsage` branch. The existing pause reasons stay as they are.
2. **Record settlement retries.** In `pauseSettlement`, persist `settlementProgress` with the same transaction that schedules the retry. Do not change the cadence or the one-hour ceiling.
3. **Exhaust honestly.** In `closeStalledSettlement`, set `settlementProgress.exhausted = true` and `nextRetryAt = undefined` alongside `closedTurn`. The turn then projects as completed (from the earlier receipt) and the settlement as `needs_operator`, with the hold retained. The existing “could not be settled within an hour” message is unchanged.
4. **Clear on success.** In `recordTurnOutcome`, clear `settlementProgress` with `settlementError`. Keep `turnCompletion` for one turn; it is pruned with the turn record and is what makes the completion receipt durable across a restart. Clear it when a new run starts in `startRun`, next to `closedTurn: undefined`.
5. **Operator retry.** In [`reopenClosedTurn`](../../src/conversation/recovery-actions.ts#L393), also clear `settlementProgress` so a re-armed turn reports `retrying` rather than a stale `needs_operator`.
6. **Do not resend.** Nothing in the settlement path calls the prompt route; the retry re-reads the session context and the durable log. The regression in §8 asserts the prompt count does not change.

## 7. Tool activity for a live turn

The isolated #149 run confirmed that OpenCode's assistant tool parts expose
creation, execution and completion timestamps. The existing Work status still
showed the turn's start time while the tool awaited approval. The local #148
follow-up reads the newest valid tool timestamp from the already fetched
session context and saves it on the current turn. The state write checks turn
and session ownership and advances only when the timestamp increases.

Work projects `tool_observed` when that timestamp is newer than the latest
execution step. Stop, retry and completion milestones keep precedence. The
progress write carries a timestamp only. The hosted progress check and the
missing usage acknowledgement rehearsal are tracked in the master plan.
[Runtime poll](../../src/conversation/turn-execution.ts) ·
[Progress projection](../../src/work-progress.ts) ·
[Regression](../../test/turn-stop-observation.test.ts) ·
[Master plan](../roadmap.md#dispatch-friction).

## 8. Test plan

All worker tests; no new live calls.

| Test | File | Assertions |
| --- | --- | --- |
| Two-turn completion with unacknowledged usage | [`test/turn-settlement.test.ts`](../../test/turn-settlement.test.ts) | Turn 1 with a terminal assistant + cost but a durable log without the execution terminal: `phase: settling`, hold retained, `turnCompletion` present, turn 1 projects `completed` with `accounting: held`, `progress.kind: completed_unsettled`, `attention: settlement`, settlement `progressing` with a future `nextRetryAt`; turn 2 stays `queued` with position 1 and `queueDepth: 1`. |
| Retry does not resend the prompt | same | Drive `turn:observe` twice more; the prompt counter stays 1 and `settlementProgress.attempts` increases with a new `lastAttemptAt`. |
| Acknowledgment settles | same | Flip the fake log to include the execution terminal; drive observe plus `admission:retry` with a queued head: turn 1 clears `settlementError`, releases the hold, projects `accounting: settled`, and turn 2 reaches dispatch with a second prompt. |
| Closure is operator-visible | same | Force `runStartedAt` older than the stall ceiling, drive observe: `closedTurn.reason: settlement_expired`, `settlementProgress.exhausted`, settlement `needs_operator`, turn still projects completed, hold retained, phase idle. |
| Pure status table | new `tests/settlement-status.test.ts` | The four rules and the `hold` flag, including a closed turn and a legacy pause with no progress record. |
| Slack line | [`tests/slack-commands.test.ts`](../../tests/slack-commands.test.ts) | `!status` renders the same state word and next-check time for a retrying settlement. |

The fake container in `test/turn-settlement.test.ts` gained one optional `/prompt` counter so the no-resend rule is measurable. Existing tests pass nothing and are unchanged.

## 9. Risks and open questions

- **Double reporting.** The projection must apply only to the turn named by `turnCompletion`, never to a historical turn that happens to be the last record.
- **Legacy state.** A conversation already paused when this ships has `settlementError` but no `settlementProgress`. It reports `retrying` with null timestamps; it does not claim a retry that is not scheduled. If the operator needs the stronger signal, the closure path will set `exhausted`.
- **Settlement reason.** `settlementError` currently carries raw error text. Keep it bounded at the write site; do not add a second free-text field.
- **Turn projection vs stored state.** Callers see `completed`; the store still says `running`. Any code that reads the stored turn (recovery classification, admission gating) keeps today's semantics. This is intentional, and the plan should be rejected if a consumer needs the stored state to change too.
- **Resolved: successor visibility.** `queueDepth` plus the per-turn `queuePosition` answers the roadmap's “separately” without copying the operator recovery summary onto the public work view. Copying it exposed internal queue entry ids and failed the CLI conformance leak check.

## 10. Slice order

1. State fields + `settlementStatus` + unit tests.
2. Completion receipt and projection in `publicTurn` / `turnProgress` / `turnList` / `turnStatusReceipt`.
3. Retry persistence and exhaustion at closure, plus the operator-retry reset.
4. Slack line.
5. Two-turn integration test and the `ci:local` gate.

Each slice leaves the suite green; no behavior changes until slice 2 becomes visible, so a partial landing is safe to park.

## 11. Local verification

Run on 2026-11-24 against the working tree based on `14a4229`.

| Check | Result |
| --- | --- |
| `bun run test` | 787 tests across 102 files. |
| `bun run test:workers` | 667 tests across 100 files serially. |
| `bun run test:workers` with file parallelism | 665/667; `test/provider-egress-entrypoint.test.ts` timed out at its 5 s limit and the still-running first request then hit the second test's `fetch` stub. The file passes alone, and no provider-egress code is touched by this slice. |
| `bun run check:quality` | Lint ratchet, strict types, DRY and file size pass; telemetry stays advisory. |
| `bun run typecheck` | Root, tests, worker tests and UI projects pass. |

These November 24 checks were local. The later [hosted rehearsal](../roadmap.md#hosted-148-verification)
used the matching deployed image and withheld a real OpenCode log row before
separately dropping a committed Settings acknowledgement.
