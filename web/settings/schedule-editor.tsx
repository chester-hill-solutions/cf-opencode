import { useRef, useState } from "react"
import { Button, Checkbox } from "@aboiteau/ui"
import { ApiError } from "../shared/api"
import { defaults, settings, scheduleUpdate, PreviewTimes, type Preview } from "../workspace/automation-settings"
import { WorkAutomationEditor } from "../workspace/work-automation-editor"
import { previewAutomation, saveAutomation } from "../workspace/work-data"
import { accessDenied, validStatus, type Schedule } from "./automation-data"
import type { Automations } from "./use-automations"

type Props = { item: Schedule; actions: Automations; disabled: boolean }

export function focusHeading(node: HTMLElement | null) {
  node?.focus()
}

function issue(action: string, cause: unknown) {
  if (cause instanceof ApiError && cause.status === 409) {
    return "The schedule or its destination changed. Copy your edits before cancelling and refreshing automations."
  }
  if (accessDenied(cause)) return "Check your sign-in and access to this agent."
  if (action === "preview") return "Couldn’t preview the next run. Check the local time and time zone."
  return "Couldn’t confirm the save. Your edits are still here."
}

function savedMessage(rule: NonNullable<Schedule["status"]["rule"]>) {
  if (!rule.enabled) return "Schedule saved. Still paused."
  return rule.scheduleEnabled === false ? "Automation saved. Schedule off." : "Schedule saved and enabled."
}

export function ScheduleEditor({ item, actions, disabled }: Props) {
  const { conversation, status } = item
  const { rule, scope } = status
  const [draft, setDraft] = useState(() => rule ? settings(rule) : defaults())
  const [deliver, setDeliver] = useState(status.slackDelivery)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [action, setAction] = useState<"save" | "preview">()
  const [error, setError] = useState("")
  const active = useRef(false)
  const locked = disabled || !!action

  const enabled = rule?.enabled ?? true
  async function save() {
    if (!scope) return
    const input = { draft, ruleID: rule?.ruleID ?? null, revision: rule?.revision ?? null, scope }
    const body = scheduleUpdate(input, enabled, deliver, status.slackDestination?.url)
    const next = await saveAutomation("", conversation, body)
    if (!validStatus(next) || !next.rule) throw new Error()
    actions.replace({ conversation, status: next }, savedMessage(next.rule))
  }

  async function submit(kind: "save" | "preview") {
    if (active.current || !scope) return
    active.current = true
    setAction(kind)
    setError("")
    setPreview(null)
    try {
      if (kind === "preview") {
        setPreview(await previewAutomation("", conversation, draft))
        return
      }
      await save()
    } catch (cause) {
      setError(issue(kind, cause))
    } finally { active.current = false; setAction(undefined) }
  }

  return (
    <div className="agent-automation-edit">
      <h4 tabIndex={-1} ref={focusHeading}>{rule ? "Edit schedule" : "New automation"}</h4>
      {!rule && <p className="agent-automation-meta">{conversation}</p>}
      {status.slackDestination && (
        <Checkbox isSelected={deliver} onChange={setDeliver} isDisabled={locked}>
          Deliver results to the verified Slack thread
        </Checkbox>
      )}
      <WorkAutomationEditor draft={draft} isNew={!rule} disabled={locked || !scope}
        onChange={value => { setDraft(value); setPreview(null); setError("") }}
        saving={action === "save"} onSave={() => void submit("save")}
        previewing={action === "preview"} onPreview={() => void submit("preview")} />
      {preview && <PreviewTimes preview={preview} timeZone={draft.timeZone} />}
      {error && <p role="alert">{error}</p>}
      <div><Button variant="ghost" isDisabled={locked} onPress={() => actions.open()}>Cancel editing</Button></div>
    </div>
  )
}
