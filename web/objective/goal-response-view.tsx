import { Button, Field, FieldLabel, RadioGroup, RadioGroupItem, Status, Textarea } from "@aboiteau/ui"
import type { ObjectiveExecution } from "../../src/objective-execution"
import type { BrowserAgent } from "../shared/agent-scope"
import type { Goal } from "./goal-data"
import { canDecide, canRead, canRequest, canSettle, reservation } from "./goal-response"
import { Summary } from "./goal-view"
import type { GoalEditor } from "./use-goal"

const unavailable = {
  owner_required: "Only a workspace owner who created this goal can request a response.",
  disabled: "The operator has disabled private responses.",
  model_required: "Private responses require GPT-6 Luna as this agent’s model.",
  key_required: "Connect an OpenAI key in agent settings to request a private response.",
  budget: "A response requires at least $" + reservation + " USD in available budget.",
  open_decisions: "Resolve the open questions before requesting a response.",
  already_started: "This goal has already used its one attempt.",
  ready: "Refresh to check whether this revision is eligible.",
  unavailable: "Private responses are unavailable. Refresh to check again.",
}

function Cost({ run }: { run: ObjectiveExecution }) {
  const amount = run.costUSD === null ? "Cost unknown" : "$" + run.costUSD + " USD"
  if (run.settlement === "settled") return <p>Settled cost · {amount}</p>
  return <p>{run.settlement === "held" ? "$" + run.reservationUSD + " USD reserved · Settlement unconfirmed" : "Settlement unknown"} · {amount}</p>
}

function Receipt({ run }: { run: ObjectiveExecution }) {
  const decision = run.review
  return <>
    <Status tone={run.state === "completed" ? "neutral" : "warning"}>Revision {run.objectiveRevision} · {run.state}</Status>
    {!run.current && <p className="objective-warning">Earlier revision only. Editing can’t renew the attempt or transfer a decision.</p>}
    <Cost run={run} />
    <p>Text only. No files changed or checks run.</p>
    {decision ? <>
      <h4>{decision.verdict === "accept" ? "Accepted" : "Refused"} by owner · Revision {decision.expectedRevision}</h4>
      <p className="goal-text">{decision.rationale}</p>
      <p className="objective-note">{new Date(decision.reviewedAt).toLocaleString()}</p>
    </> : <p>No decision recorded.</p>}
    <details>
      <summary>Request and evidence</summary>
      <p>Authorized by owner · {new Date(run.authorizedAt).toLocaleString()}</p>
      <p>{run.model} · Reserved ${run.reservationUSD} USD</p>
      <p className="objective-note">Cost covers reported model usage. Infrastructure and unreported charges are excluded.</p>
      {run.finishedAt !== null && <p>Finished {new Date(run.finishedAt).toLocaleString()}</p>}
      <dl className="objective-facts">
        <div><dt>Turn</dt><dd><code>{run.turnID}</code></dd></div>
        <div><dt>Request SHA-256</dt><dd><code>{run.inputSHA256}</code></dd></div>
        <div><dt>Criteria SHA-256</dt><dd><code>{run.criteriaSHA256}</code></dd></div>
        {run.replySHA256 && <div><dt>Response SHA-256</dt><dd><code>{run.replySHA256}</code></dd></div>}
      </dl>
    </details>
  </>
}

function ResponseStatus({ run, editor }: { run: ObjectiveExecution; editor: GoalEditor }) {
  return <section className="objective-card goal-response">
    <Receipt run={run} />
    {canSettle(run) && <>
      <p>Reconcile this charge with the reservation. This won’t send another request.</p>
      <Button isDisabled={!!editor.pending} onPress={() => editor.act({ type: "settle" })}>Reconcile cost</Button>
    </>}
    {canRead(run) ? <Button variant="outline" isDisabled={!!editor.pending}
      onPress={() => editor.act({ type: "result" })}>View response</Button>
      : run.state === "failed" ? <p>The attempt failed. No second request is available.</p>
      : <p>Refresh the goal to check this attempt. No second request will be sent.</p>}
  </section>
}

function ConfirmRequest({ saved, agent, editor }: { saved: Goal; agent: BrowserAgent; editor: GoalEditor }) {
  return <>
    <h3 tabIndex={-1} ref={focusBody}>Request one response · Revision {saved.current.revision}</h3>
    <p><strong>{agent.workspaceName || agent.tenantID} · {agent.name || agent.agentID}</strong></p>
    <p>Send the goal, context, criteria and constraints below to OpenAI GPT-6 Luna using this agent’s key.
      Work saves the order and private reply. Up to 4,096 output tokens. No repository access, tools or code changes.</p>
    <Summary value={saved.current} />
    <section className="objective-card goal-response">
      <p>Reserve <strong>${reservation} USD</strong> for one attempt. Actual cost may differ.
        Editing this goal won’t renew the attempt.</p>
      <Button isDisabled={!!editor.pending} onPress={() => editor.act({ type: "dispatch" })}>Request response</Button>
    </section>
  </>
}

function Decision({ editor }: { editor: GoalEditor }) {
  const draft = editor.view.review ?? { rationale: "" }
  return <section className="objective-card goal-fields">
    <h4>Does this response meet the criteria?</h4>
    <p>Check the claims yourself. Work saves your reason with this final decision. No further work or spending is authorized.</p>
    <RadioGroup aria-label="Decision" isDisabled={!!editor.pending} onChange={value => {
      if (value === "accept" || value === "refuse") editor.review({ ...draft, verdict: value })
    }}>
      <RadioGroupItem value="accept">Accept response</RadioGroupItem>
      <RadioGroupItem value="refuse">Refuse response</RadioGroupItem>
    </RadioGroup>
    <Field>
      <FieldLabel htmlFor="goal-reason">Reason (required)</FieldLabel>
      <Textarea id="goal-reason" required rows={3} maxLength={1200} disabled={!!editor.pending}
        value={draft.rationale} onChange={event => editor.review({ ...draft, rationale: event.target.value })} />
    </Field>
    <Button isDisabled={!!editor.pending || !draft.verdict || !draft.rationale.trim()}
      onPress={() => editor.act({ type: "review", draft })}>Record decision</Button>
  </section>
}

export function focusBody(node: HTMLElement | null) {
  node?.focus({ preventScroll: true })
  node?.scrollIntoView({ block: "nearest" })
}

function ReadResponse({ saved, run, editor }: { saved: Goal; run: ObjectiveExecution; editor: GoalEditor }) {
  const revision = run.current ? saved.current : saved.history[run.objectiveRevision - 1]
  if (!revision) return <p role="alert">Original revision unavailable. Refresh the goal.</p>
  return <>
    <h3 tabIndex={-1} ref={focusBody}>Response · Revision {run.objectiveRevision}</h3>
    <section className="objective-card goal-response"><Receipt run={run} /></section>
    <section className="objective-card">
      <h4>Acceptance criteria</h4>
      <p className="goal-text">{revision.workOrder.acceptanceCriteria}</p>
      <details><summary>View full order</summary><Summary value={revision} /></details>
    </section>
    <section className="objective-card">
      <h4>Model response</h4>
      <p dir="auto" className="goal-text">{editor.view.reply}</p>
    </section>
    {canDecide(run) && <Decision editor={editor} />}
    {run.settlement !== "settled" && <p>Decision unavailable until the cost settles.</p>}
  </>
}

export function GoalResponse({ editor, agent }: { editor: GoalEditor; agent?: BrowserAgent }) {
  const { saved, stale, form, reply } = editor.view
  if (!saved || stale || form || !saved.availability) return null
  if (agent?.role !== "owner" || saved.availability === "owner_required") return <p>{unavailable.owner_required}</p>
  if (saved.execution) {
    return reply ? <ReadResponse saved={saved} run={saved.execution} editor={editor} />
      : <ResponseStatus run={saved.execution} editor={editor} />
  }
  return <Offer saved={saved} agent={agent} editor={editor} />
}

function Offer({ saved, agent, editor }: { saved: Goal; agent: BrowserAgent; editor: GoalEditor }) {
  if (!canRequest(saved)) return <p className="objective-note">{unavailable[saved.availability ?? "unavailable"]}</p>
  if (editor.view.confirming) return <ConfirmRequest saved={saved} agent={agent} editor={editor} />
  return <section className="objective-card goal-response">
    <h4>One private response</h4>
    <p>GPT-6 Luna · ${reservation} USD reservation · Text only, no code changes</p>
    <Button isDisabled={!!editor.pending} onPress={editor.confirm}>Review request</Button>
  </section>
}
