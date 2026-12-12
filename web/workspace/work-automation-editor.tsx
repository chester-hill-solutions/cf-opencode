import { useId, useRef, useState, type FormEvent } from "react"
import { Button, Field, FieldLabel, Textarea } from "@aboiteau/ui"
import { ScheduleFields } from "./schedule-fields"
import { describeTiming } from "./schedule-pattern"
import type { AutomationDraft } from "../../src/workspace-automation"

type InvalidField = "task" | "zone"

const fieldErrors: Record<InvalidField, string> = {
  task: "Enter a task for this schedule.",
  zone: "Enter a valid IANA time zone, such as America/Toronto.",
}

export interface WorkAutomationEditorProps {
  draft: AutomationDraft
  onChange(draft: AutomationDraft): void
  onSave(): void
  disabled: boolean
  saving: boolean
  previewing: boolean
  isNew: boolean
  onPreview(): void
  onReset?: () => void
}

function MissedRunPolicyField({
  id,
  value,
  disabled,
  onChange,
}: {
  id: string
  value: AutomationDraft["missedRunPolicy"]
  disabled: boolean
  onChange(value: AutomationDraft["missedRunPolicy"]): void
}) {
  return (
    <fieldset className="settings-fieldset" disabled={disabled} aria-describedby={`${id}-hint`}>
      <legend>When a run is missed</legend>
      <div className="review-sync-option">
        <input id={`${id}-skip`} type="radio" name={`${id}-missedRunPolicy`} value="skip" checked={value === "skip"} onChange={() => onChange("skip")} />
        <label htmlFor={`${id}-skip`}>Skip missed runs</label>
      </div>
      <div className="review-sync-option">
        <input id={`${id}-catch-up`} type="radio" name={`${id}-missedRunPolicy`} value="catch-up-once" checked={value === "catch-up-once"} onChange={() => onChange("catch-up-once")} />
        <label htmlFor={`${id}-catch-up`}>Catch up once</label>
      </div>
      <p id={`${id}-hint`} className="connection-note">After five minutes, catch up once runs only the latest missed occurrence.</p>
    </fieldset>
  )
}

export function WorkAutomationEditor({
  draft,
  onChange,
  onSave,
  disabled,
  saving,
  previewing,
  isNew,
  onPreview,
  onReset,
}: WorkAutomationEditorProps) {
  const id = useId()
  const taskRef = useRef<HTMLTextAreaElement>(null)
  const zoneRef = useRef<HTMLInputElement>(null)
  const [invalid, setInvalid] = useState<InvalidField | null>(null)
  const locked = disabled || saving
  const invalidTiming = !describeTiming(draft)

  function update<K extends keyof AutomationDraft>(key: K, value: AutomationDraft[K]) {
    setInvalid(null)
    onChange({ ...draft, [key]: value })
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (invalidTiming || locked) return
    if (!draft.task.trim()) {
      setInvalid("task")
      taskRef.current?.focus()
      return
    }
    try {
      if (!/^[A-Za-z]/.test(draft.timeZone)) throw new Error("Invalid named time zone")
      new Intl.DateTimeFormat("en-US", { timeZone: draft.timeZone }).format()
    } catch {
      setInvalid("zone")
      zoneRef.current?.focus()
      return
    }
    setInvalid(null)
    onSave()
  }

  return (
    <form className="work-composer" aria-label="Automation settings" onSubmit={submit}>
      <fieldset className="settings-fieldset" disabled={locked}>
        <legend className="sr-only">Schedule settings</legend>
        <Field>
          <FieldLabel htmlFor={id + "-task"}>Task (required)</FieldLabel>
          <Textarea ref={taskRef} id={id + "-task"} name="task" value={draft.task} required aria-invalid={invalid === "task" || undefined}
            aria-describedby={invalid === "task" ? id + "-error" : undefined} onChange={event => update("task", event.target.value)} />
        </Field>
        <ScheduleFields draft={draft} id={id} zoneRef={zoneRef} invalidZone={invalid === "zone"}
          disabled={locked} onChange={next => { setInvalid(null); onChange(next) }} />
        <MissedRunPolicyField
          id={`${id}-policy`}
          value={draft.missedRunPolicy}
          disabled={locked}
          onChange={(value) => update("missedRunPolicy", value)}
        />
      </fieldset>
      {invalid && <p id={`${id}-error`} className="field-error" role="alert">{fieldErrors[invalid]}</p>}
      <div className="work-actions">
        <Button type="submit" pending={saving} pendingLabel="Saving…" isDisabled={locked || invalidTiming}>
          {isNew ? (draft.scheduleEnabled === false ? "Save automation" : "Save and enable") : "Save schedule"}
        </Button>
        <Button type="button" variant="outline" isDisabled={locked || invalidTiming} pending={previewing} pendingLabel="Checking…" onPress={onPreview}>
          Preview next runs
        </Button>
        {onReset && (
          <Button type="button" variant="outline" isDisabled={locked} onPress={() => { setInvalid(null); onReset() }}>
            Reset edits
          </Button>
        )}
      </div>
    </form>
  )
}
