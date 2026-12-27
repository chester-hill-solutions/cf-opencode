import { useState } from "react"
import { Button, Field, FieldDescription, FieldLabel, Input, Status, Textarea } from "@aboiteau/ui"
import { objectivePath } from "../../src/objective-link"
import type { ObjectiveRevision } from "../../src/objective-record"
import { WORK_ORDER_DETAIL_LIMIT, WORK_ORDER_GOAL_LIMIT } from "../../src/work-order-contract"
import { workOrderFields } from "../workspace/work-order-fields"
import type { Draft, Goal } from "./goal-data"

export function LinkRow({ id }: { id: string }) {
  const [notice, setNotice] = useState("")
  const link = new URL(objectivePath(id), window.location.origin).href
  async function copy() {
    try { await navigator.clipboard.writeText(link); setNotice("Link copied.") }
    catch { setNotice("Copy the goal ID above to reopen it in Work.") }
  }
  return <div className="objective-row">
    <span>Goal ID · <code>{id}</code></span>
    <Button size="sm" variant="outline" type="button" onPress={() => void copy()}>Copy goal link</Button>
    {notice && <span role="status">{notice}</span>}
  </div>
}

function Decisions({ questions, change }: { questions: string[]; change(next: string[]): void }) {
  return <fieldset className="goal-fields">
    <legend>Open questions</legend>
    <p className="objective-note">Record up to 16 decisions still to make. These are separate from live permission requests.</p>
    {questions.map((value, index) => <Field key={index}>
      <FieldLabel htmlFor={"goal-question-" + index}>Question {index + 1}</FieldLabel>
      <Textarea id={"goal-question-" + index} required maxLength={512} rows={2} value={value}
        onChange={event => change(questions.map((q, i) => i === index ? event.target.value : q))} />
      <Button variant="outline" size="sm" type="button" onPress={() => change(questions.filter((_, i) => i !== index))}>
        Remove question {index + 1}
      </Button>
    </Field>)}
    <Button variant="outline" size="sm" type="button" isDisabled={questions.length >= 16}
      onPress={() => change([...questions, ""])}>Add a question</Button>
  </fieldset>
}

export function GoalFields({ draft, update, disabled }: {
  draft: Draft; update(next: Draft): void; disabled: boolean
}) {
  const patch = (values: Partial<Draft>) => update({ ...draft, ...values })
  return <fieldset className="goal-fields" disabled={disabled}>
    <legend className="sr-only">Goal details</legend>
    <Field>
      <FieldLabel htmlFor="goal-intent">Goal (required)</FieldLabel>
      <Textarea id="goal-intent" rows={3} required maxLength={WORK_ORDER_GOAL_LIMIT} value={draft.goal}
        onChange={event => patch({ goal: event.target.value })} />
    </Field>
    {workOrderFields.map(({ key, label }) => <Field key={key}>
      <FieldLabel htmlFor={"goal-" + key}>{label}{key === "acceptanceCriteria" && " (required)"}</FieldLabel>
      <Textarea id={"goal-" + key} rows={2} maxLength={WORK_ORDER_DETAIL_LIMIT} value={draft[key]}
        required={key === "acceptanceCriteria"} onChange={event => patch({ [key]: event.target.value })} />
    </Field>)}
    <Field>
      <FieldLabel htmlFor="goal-budget">Spending ceiling (USD)</FieldLabel>
      <Input id="goal-budget" type="number" inputMode="decimal" step="any" min={0} required value={draft.ceiling}
        onChange={event => patch({ ceiling: event.target.value })} aria-describedby="goal-cost-hint" />
      <FieldDescription id="goal-cost-hint">Zero means no new spend. This records your limit without reserving funds or changing agent limits.</FieldDescription>
    </Field>
    <Decisions questions={draft.questions} change={questions => patch({ questions })} />
  </fieldset>
}

export function Summary({ value }: { value: ObjectiveRevision }) {
  return <article className="objective-card">
    <p className="objective-note">Revision {value.revision} · Saved {new Date(value.recordedAt).toLocaleString()}</p>
    <h3>{value.workOrder.goal}</h3>
    <dl className="objective-facts">
      {workOrderFields.map(({ key, label }) => <div key={key}><dt>{label}</dt><dd>{value.workOrder[key] || "None specified"}</dd></div>)}
      <div><dt>Spending ceiling</dt><dd>{value.spendCeilingUSD === 0 ? "No new spend" : "$" + value.spendCeilingUSD + " USD"}</dd></div>
      <div><dt>Open questions</dt><dd>{value.unresolvedDecisions.length
        ? <ul>{value.unresolvedDecisions.map(question => <li key={question}>{question}</li>)}</ul>
        : "None recorded"}</dd></div>
    </dl>
  </article>
}

function Evidence({ goal, stale }: { goal: Goal; stale: boolean }) {
  const { decision, current } = goal
  if (stale || (decision && decision.objectiveRevision !== current.revision)) return (
    <p className="objective-warning">This snapshot may be out of date. Refresh before relying on it.</p>
  )
  if (!decision) return <p className="objective-note">Result, verification and actual cost are unknown.</p>
  return <section className="objective-card">
    <Status tone={decision.status === "blocked" ? "warning" : "neutral"}>Evidence · {decision.status}</Status>
    {decision.result && <p>Commit <code>{decision.result.commit}</code> · Tree <code>{decision.result.tree}</code></p>}
    {decision.check && <p>Check <code>{decision.check.requestID}</code> · {decision.check.outcome}</p>}
    <p>No acceptance recorded. Actual cost is unknown.</p>
    <details>
      <summary>Review requirements and risks</summary>
      <ul>{[...decision.requires, ...decision.residualRisks].map(item => <li key={item}>{item}</li>)}</ul>
    </details>
  </section>
}

export function SavedGoal({ goal, stale }: { goal: Goal; stale: boolean }) {
  return <>
    <LinkRow id={goal.objectiveID} />
    <Summary value={goal.current} />
    {(!goal.execution || stale) && <Evidence goal={goal} stale={stale} />}
    {goal.history.length > 0 && <details>
      <summary>Original goal and earlier revisions ({goal.history.length})</summary>
      {goal.history.map(item => <Summary key={item.revision} value={item} />)}
    </details>}
  </>
}
