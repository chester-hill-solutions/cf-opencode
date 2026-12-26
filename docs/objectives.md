# Resume a saved objective

An Objective ID identifies a plan independently of a turn, conversation, job or
runtime. Keep the ID when you close the originating client. In a new session,
sign in as the same person, select the same workspace and agent, then fetch the
objective. This works before any prompt is sent. No container needs to stay up.

## In Work

1. Open **Saved goal** in Work. Choose **New goal** or paste the goal ID
   and select **Resume goal**. Saving records the plan without starting work.
2. For eligible plans, select **Review request**. Check the workspace, agent,
   exact revision, provider and reservation. Select **Request response** at
   the end of the order only when ready to use this goal’s single attempt.
3. Select **Refresh goal** if confirmation was lost. This only reads status.
   **Reconcile cost** appears for a measured charge with unconfirmed settlement.
4. Select **View response** to verify the reply and compare it with the original
   criteria. For a settled current response, choose **Accept response** or
   **Refuse response**, give a reason and select **Record decision**. Editing
   first closes review of that revision.

**Review local receipt** opens a separate offline artifact. It cannot authorize
a request or record a decision on a saved goal.

## Caller continuity

**Keep the Objective ID.** Only Work in a verified browser can reopen the
saved plan by that ID. A turn link does not identify the plan or prove
which criteria the response satisfied.

| Authorized caller | What can be found, read or acted on | Evidence |
| --- | --- | --- |
| Web · Work | The creator can resume by known ID, read revision history and edit. For private text, the current verified owner can dispatch, reconcile, retrieve the exact reply and [verify and review it](#reconstruct-and-review). | [Selection](../src/browser-work-scope.ts#L192-L195), [owner and revision](../src/objective-route.ts#L29-L70), [fresh login](../test/helpers/objective-record.ts#L125-L130), [one response](../test/helpers/objective-dispatch.ts#L83-L108) |
| Slack | **Objective unavailable.** In a mapped thread, inspect status, stop work or answer a pending form. Status does not verify a reply or locate an arbitrary turn. | [Commands](../src/slack-commands.ts#L620-L630), [saved status](../test/slack-commands.test.ts#L404), [stale form](../test/slack-commands.test.ts#L301) |
| CLI | **Objective unavailable.** List turns in a conversation, inspect a named turn, read retained text, cancel or answer a question. | [Commands](../tools/cli/main.ts#L215-L222), [reply](../test/cli-conformance.test.ts#L67-L112), [cancel](../test/cli-conformance.test.ts#L152) |
| MCP | **Objective unavailable.** With a scoped key, use the conversation and turn for status, wait, read or cancel. Questions use conversation scope. Replaying a work order returns a turn link. | [Tools](../src/mcp.ts#L147-L215), [scope and revocation](../test/mcp.test.ts#L167-L223), [link and replay](../test/mcp.test.ts#L225) |
| Public API · tenant key | List turns and read retained replies with read scope. Cancellation and answers require control scope. **Access denied** to the browser Objective handler: a key cannot select the creator's session. | [Session gate](../src/browser-work-scope.ts#L117-L123), [route fallback](../src/index.ts#L298-L303), [capabilities](../src/api-key-scope.ts#L162-L203), [HTTP checks](../test/cli-conformance.test.ts#L67-L118) |

**Access denied** describes an authority check, not a promised HTTP status.
[Missing selection](../test/helpers/objective-record.ts#L109-L119) and
[another creator or revoked membership](../test/helpers/objective-record.ts#L151-L166)
do not reveal the plan. An unavailable command makes no such access attempt.

**Internal only · [#695](https://github.com/chester-hill-solutions/cf-opencode/issues/695).**
The [trusted host](../src/provider-channel/repository-admission.ts#L104-L121)
resolves the original approval from owner, agent and Objective ID. The
[restart and refusal tests](../test/repository-result.test.ts#L153-L224)
cover the private coding receipt. None of these five callers exposes that
recovery operation, including Work's text result.

**Unproven · [#134](https://github.com/chester-hill-solutions/cf-opencode/issues/134).**
The fixtures do not establish that another interface can resume the same
revision, verify its result or answer a pending question exactly once across
clients. Compare `objective` (browser boundary and delegated methods) with
`conversationOrTurn` by caller. The projection lists source registrations,
not successful calls.

```sh
bun bench/hybrid/workflows/check.ts --callers
bun run test:workers test/auth-foundation.test.ts test/slack-commands.test.ts test/cli-conformance.test.ts test/mcp.test.ts test/repository-result.test.ts
```

## Version 1

Use `/api/objectives/<id>` with a lowercase UUIDv4 from `crypto.randomUUID()`.
Keep the ID before sending the first request so a dropped acknowledgement can
be reconciled. The ID is an address, never an access token.

All operations require the current verified browser session with Work access,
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

Before dispatch, reads and writes include a read-only [decision](../src/objective-acceptance.ts)
for the current revision. Compare `objectiveRevision`, `inputSHA256` and
`criteriaSHA256` before relying on evidence. Editing or reverting a plan
invalidates earlier checks. Open questions yield `blocked`. Otherwise the
plan reports `unverified` because it has no trusted link to a Work result yet. `result`, `check` and actual `costUSD` are null. `accepted` stays
false. Never send a decision back in a write.

`requires` lists the outstanding checks and `residualRisks` explains remaining
uncertainties. Even an independent check on an exact committed tree establishes
only that command's result. Accepting the goal requires evidence covering the
criteria or an authorized review of that revision. Publishing is separate.

## Request one private text response

Saving a plan never starts work. The first execution profile allows the
verified creator who still owns the workspace to authorize **one** Work turn
across the entire revision history. The [contract](../src/objective-execution.ts)
returns `availability` and a nullable `execution`. Use only `ready` with no
existing execution, and confirm the exact revision, agent and scope first.

The deployment must already allow the model channel. The selected agent
must have its own active OpenAI API key, use `openai/gpt-6-luna` and
permit unrestricted Internet access. Restricted agents cannot use this
profile. A missing key, unsupported model or disabled channel leaves plans
readable. No installation or credential is provisioned by this action.

**POST** `/api/objectives/<id>/dispatch` with the current selection and CSRF.

```json
{"schemaVersion":1,"expectedRevision":1,"profile":"one-response-v1"}
```

The server sends the saved goal, context, constraints and criteria to the
named provider in one text request. No tools, branch, checkout, publication,
container or ordinary shared conversation are involved. The private Work
turn retains the order and response. The provider receives no review,
planning questions or browser identity from the adapter. Keep credentials
out of all text. No response can approve itself or authorize another run.

Unresolved questions, a stale revision, a ceiling under $0.266 or inadequate
agent daily budget block admission. The [bounded request](../src/provider-channel/model.ts)
allows at most 4,096 output tokens. The hold covers one model call under the
[fixed rate card](../src/provider-channel/pricing.ts), including long context.
The recorded cost uses returned token counts. It excludes infrastructure,
human review and unreported provider charges. This bound only applies to
this profile. Ordinary Work's $0.10 admission hold does not cap running cost.

### Reconstruct and review

1. Read the saved goal. Once admitted, `execution` replaces the unbound
   file-check decision. Match its `objectiveRevision` to `current` or
   `history`. The server recomputes input, criteria, Work order and reply
   hashes and checks the current owner against the original owner identity.
   The receipt records the role, authorization time, model, turn, reservation,
   outcome, reported charge and settlement. It conveys no offline authority.
2. Deliberately retrieve the private text with **GET** `/api/objectives/<id>/result`.
   Match the revision, turn and SHA-256 of the returned UTF-8 reply to the
   execution. Treat the reply as untrusted. A completed response means that
   text arrived. Check each criterion yourself, including constraints the
   model could not verify. Record any unsupported claims or unresolved risks.
3. Only the verified owner can review a completed, settled response to the
   current revision. **POST** `/api/objectives/<id>/review` with
   `schemaVersion: 1`, `expectedRevision`, `turnID`, `replySHA256`, a
   `verdict` of `accept` or `refuse`, and a nonempty `rationale`.
   The decision is final for these bytes. An identical retry returns it.
   A later edit retains the decision with `execution.current` false, even if
   the wording is subsequently restored. Only a current accepted review
   supports human acceptance of this text. It proves no external effects.

### Recover without repeating work

After a lost acknowledgement, GET the goal first. The original claim and
usage hold share a transaction and survive Work key expiry. An exact
dispatch retry can return the original receipt or finish recording an
already measured charge. It cannot send an admitted request again. A
response pending for two minutes without a receipt becomes unknown.
Unknown cost remains null. Keep the original reservation for investigation
when a send or its effects cannot be established.

For a known completed or failed charge with unconfirmed settlement, **POST**
`/api/objectives/<id>/settle` with `schemaVersion: 1` and the original
`turnID`. This reconciles only that receipt, including after an edit.
A held receipt means release has not been confirmed. The ledger might
already have applied a release whose acknowledgement was lost. An unknown
charge cannot be reconciled by guessing zero.

## Verification and limits

Run `bun run test:workers test/auth-foundation.test.ts test/request-body.test.ts`
and `bun test tests/objective*.test.ts`. The [plan](../test/helpers/objective-record.ts),
[turn](../test/helpers/objective-dispatch.ts) and [fault](../test/helpers/dispatch-recovery.ts)
fixtures use isolated D1, Durable Objects and synthetic provider traffic.
They cover fresh sign-in, false reviews, revocation, budget checks, lost
responses, interrupted settlement and changing revisions.

For the browser path, install Playwright Chromium, run `bun run build:ui`,
then `bun --no-env-file scripts/smoke-objective-resume.ts` and
`bun --no-env-file scripts/smoke-objective-contract.ts`. The first simulates
lost responses, competing edits and settlement at desktop and phone widths.
The second uses a loopback Worker, two restarts and a synthetic provider.

The [delegation pilot](../integrations/harness/objective-pilot.md) remains
separate. Independent external clients, bounded tool-enabled Work, independent
artifact checks and observed downstream effects remain open in the
[roadmap](roadmap.md#product-work-order). No live provider run is implied.
