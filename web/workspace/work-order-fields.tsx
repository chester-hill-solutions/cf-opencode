import { Field, FieldLabel, Textarea } from "@aboiteau/ui"
import type { Ref } from "react"
import type { WorkOrderDetails, WorkOrderInput } from "../../src/work-order"
import { parseWorkOrder } from "../shared/contracts/work-order"
import { WORK_ORDER_DETAIL_LIMIT, WORK_ORDER_GOAL_LIMIT } from "../../src/work-order-contract"

export const workOrderFields = [
  { key: "context", label: "Context or source" },
  { key: "acceptanceCriteria", label: "Acceptance criteria" },
  { key: "constraints", label: "Constraints" },
] as const satisfies readonly { key: keyof WorkOrderDetails; label: string }[]

export interface WorkRequestDraft { text: string; workOrder?: WorkOrderInput }

export function normalizeWorkRequest(draft: string, details: WorkOrderInput):
  { request: WorkRequestDraft; problem?: never } | { request?: never; problem: string } {
  const text = draft.trim()
  if (!text) return { problem: "Enter a request to send." }
  const parsed = parseWorkOrder(details, text)
  if (parsed.error === "work_order_goal_too_long") {
    return { problem: `Shorten the request to ${WORK_ORDER_GOAL_LIMIT} characters when adding work order details.` }
  }
  if (parsed.error) return { problem: `Keep each work order detail within ${WORK_ORDER_DETAIL_LIMIT} characters.` }
  if ("retainGoal" in details) return { request: { text, workOrder: details } }
  if (!parsed.order) return { request: { text } }
  const { goal, ...workOrder } = parsed.order
  return { request: { text: goal, workOrder } }
}

function WorkOrderFields({ details, pending, onChange }: {
  details: WorkOrderDetails; pending: boolean; onChange(field: keyof WorkOrderDetails, value: string): void
}) {
  return (
    <details className="work-order-fields">
      <summary>Add work order details (optional)</summary>
      <fieldset>
        <legend className="sr-only">Work order details</legend>
        <p id="work-order-detail-limit" className="connection-note">Up to {WORK_ORDER_DETAIL_LIMIT} characters per field.</p>
        {workOrderFields.map(({ key, label }) => {
          const id = `work-order-${key}`
          return <Field key={key}>
            <FieldLabel htmlFor={id}>{label}</FieldLabel>
            <Textarea id={id} name={key} rows={2} value={details[key] ?? ""} readOnly={pending}
              maxLength={WORK_ORDER_DETAIL_LIMIT} aria-describedby="work-order-detail-limit"
              onChange={(event) => onChange(key, event.target.value)} />
          </Field>
        })}
      </fieldset>
    </details>
  )
}

export function WorkRequestFields({ request, details, pending, recovering, promptRef, onRequest, onDetail }: {
  request: string; details: WorkOrderDetails; pending: boolean; recovering: boolean; promptRef: Ref<HTMLTextAreaElement>
  onRequest(value: string): void; onDetail(field: keyof WorkOrderDetails, value: string): void
}) {
  return <>
    <Field>
      <FieldLabel htmlFor="workspace-prompt">Request (required)</FieldLabel>
      <Textarea ref={promptRef} id="workspace-prompt" name="request" className="workspace-prompt"
        placeholder="Describe the outcome you want and how to check it." value={request} required readOnly={pending}
        aria-describedby={recovering ? "work-submit-recovery" : undefined}
        onChange={(event) => onRequest(event.target.value)} />
    </Field>
    <WorkOrderFields details={details} pending={pending} onChange={onDetail} />
  </>
}
