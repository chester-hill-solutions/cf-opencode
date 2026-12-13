# Resume a saved objective

An Objective ID identifies a plan independently of a turn, conversation, job or
runtime. Keep the ID when you close the originating client. In a new session,
sign in as the same person, select the same workspace and agent, then fetch the
objective. This works before any prompt is sent. No container needs to stay up.

## Version 1

Use `/api/objectives/<id>` with a lowercase UUIDv4 from `crypto.randomUUID()`.
Keep the ID before sending the first request so a dropped acknowledgement can
be reconciled. The ID is an address, never an access token.

Both operations require the current verified browser session with Work access,
`x-aboiteau-session-id` and `x-aboiteau-agent-scope` from the live session view.
Writes require the usual trusted origin and `x-csrf-token`. Access is private
to the creator within that agent. Another workspace member, even an admin,
cannot read the creator's record through this API. Switching back after a
revocation still requires current membership. Browser credentials stay in the
browser. Operator, MCP and provider keys do not authorize this route.

**PUT** a complete plan with `Content-Type: application/json`. Create with
`expectedRevision` zero. To revise, send the revision you actually reviewed.

```json
{
  "schemaVersion": 1,
  "expectedRevision": 0,
  "workOrder": {
    "goal": "Reconcile the fixture invoices",
    "constraints": "Work offline with synthetic data",
    "acceptanceCriteria": "The sum agrees with the fixture ledger"
  },
  "spendCeilingUSD": 0,
  "unresolvedDecisions": ["Which reporting month?"]
}
```

**GET** returns the same record shape as a successful write. Read
`objectiveID`, `tenantID`, `agentID`, `schemaVersion`, `current` and `history`.
The current revision includes the work order, ceiling, open decisions, a
one-based revision and `recordedAt` in Unix milliseconds. History contains
all earlier revisions in order. Replacing decisions retains the prior wording
in history. The [shared types](../src/objective-record.ts) define the shape.
Clients should tolerate additive read-only response fields.

- Creation returns 201. Read, update and retries matching the current revision
  return 200. Repeating an unchanged plan adds no history. After an uncertain
  save, GET the same ID first. Compare the saved fields before resubmitting.
- A conflicting edit returns 409. Keep the draft and compare against a fresh
  read. A stale selection also requires refreshing the session. Do not silently
  send the same edit under another selection.
- A missing private record returns 404. Missing authority yields 401 or 403.
  On a 503 keep the ID and retry the read. An incomplete history cannot be
  overwritten through this route.
- Keep requests under 32 KiB. Oversized requests return 413 and invalid writes
  return 422. Goal and acceptance criteria are required. Constraints and
  context are optional. The goal allows 2,000 characters and each detail 1,200.
  Supply up to 16 distinct open questions of 512 characters each.
- This first bounded store supports 128 objectives per creator per agent and
  32 revisions per objective. Reaching either limit returns 409 without
  dropping earlier data. There is no automatic expiry or deletion endpoint.
  Keep sensitive credentials and approval links out of plan text.

## Reading the decision

Successful reads and writes include a read-only [decision](../src/objective-acceptance.ts)
for the current revision. Compare `objectiveRevision`, `inputSHA256` and
`criteriaSHA256` before relying on evidence. Editing or reverting a plan
invalidates earlier checks. Open questions yield `blocked`. Otherwise the
current API reports `unverified` because it has no trusted link to a Work
result yet. `result`, `check` and actual `costUSD` are null. `accepted` stays
false. Never send a decision back in a write.

`requires` lists the outstanding checks and `residualRisks` explains remaining
uncertainties. Even an independent check on an exact committed tree establishes
only that command's result. Accepting the goal requires evidence covering the
criteria or an authorized review of that revision. Publishing is separate.

## Scope of the proof

A zero ceiling means no spend. A positive ceiling records intent without
granting a budget or changing any agent limits. No read or write queues a
turn, answers an approval, reserves usage or claims success. Open planning
questions are separate from runtime permission requests. Execution, acceptance
and publication require their own live authority and evidence.

The [Worker proof](../test/helpers/objective-record.ts) exercises the signed-in
route with disposable D1 and Durable Objects. Run
`bun run test:workers test/auth-foundation.test.ts test/request-body.test.ts`
and `bun test tests/objective-record.test.ts`. The [existing pilot](../integrations/harness/objective-pilot.md)
still exercises separately authorized child turn receipts. This increment
does not bind a live turn to a saved objective or qualify hosted cross-client
execution. Follow [the roadmap](roadmap.md#delegated-work-review) for those checks.
