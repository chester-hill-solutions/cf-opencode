# #149 successor attempt claim

Status: design proposal for the second-effect path. The hold-retained
continuation is shipped (#1095). This note defines the separate claim required
before a further attempt, per the roadmap's successor rule. It changes no
runtime behavior.

## Why a successor is a different thing

When a turn settles, `settleTurn` releases its reservation, records the turn
outcome and clears the retry fence. The original hold no longer exists. Any
later attempt therefore creates a new effect and a new reservation. It must not
reopen the predecessor's accounting or inherit its approval.

## Required invariants

1. **Distinct attempt.** The successor has its own attempt ID, reservation,
   turn record and receipt. The predecessor's receipt is immutable.
2. **Explicit consent.** Only a caller action that names the predecessor and a
   fresh idempotency key creates a successor. Polling, retry, a model message or
   a UI refresh never does.
3. **Same scope.** Same Objective revision, work order, session and workspace
   binding. A wider scope needs a new Objective revision and review.
4. **Unchanged criteria and policy.** The successor compares the criteria digest
   and policy revision captured at the predecessor's dispatch. A change refuses
   the successor and requires a new revision.
5. **Separate reservation.** Admission decides the successor's budget normally.
   It never inherits, reopens or merges the predecessor's reservation.
6. **No replay.** The successor sends a new continuation prompt. It never
   replays the predecessor's prompt, tool calls or provider request.
7. **No permission inheritance.** Every permission is evaluated again under
   current policy. A prior approval is not a grant for the successor.

## Preconditions

- The predecessor turn is terminal and its accounting is settled: no retained
  hold, unknown receipt or paused settlement.
- The predecessor outcome is known. `outcome_unknown` refuses until reconciled.
- No active or queued successor exists for the predecessor.
- The session owner, work order and workspace binding are unchanged.
- Criteria and policy digests match the predecessor's dispatch.
- Budget admission for the successor succeeds.

## Request and receipt

`POST /turns/:id/successors` with `{ idempotencyKey }`; MCP `continue_as_successor`;
CLI `work successor <turn>`. The receipt names the successor turn and
reservation, the predecessor, and the attempt ID. Replaying the key returns the
same receipt; a different key for an existing successor returns
`successor_exists`.

## Refusals

`predecessor_unsettled`, `outcome_unknown`, `criteria_changed`,
`policy_changed`, `successor_active`, `workspace_changed`,
`consent_required`, `budget_denied`, `foreign_turn`.

## Evidence plan

A paired Worker/Bun fixture must show: one settled predecessor; a successor with
its own reservation; one prompt for the successor and none for the predecessor;
two distinct settlements; no duplicate charge; the same receipt on replay; Stop
targeting only the successor; and refusal after a criteria change or while the
predecessor is unsettled.

## Non-goals

Automatic successors, inherited permissions, extra budget, replay of uncertain
effects, or any change to the predecessor's record.

## Open questions

- Who may consent: the predecessor's creator only, or an authorized operator?
- How much predecessor context the continuation prompt may carry.
- Whether a successor reuses the work order or claims a child order.
- Which UI states distinguish continuation from successor.
