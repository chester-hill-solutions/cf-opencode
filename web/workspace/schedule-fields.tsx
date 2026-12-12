import type { RefObject } from "react"
import { Checkbox, Field, FieldLabel, Input, NativeSelect } from "@aboiteau/ui"
import type { AutomationDraft } from "../../src/workspace-automation"
import { dayLabels, describeTiming, frequency, repeatAt, selectedDays, type Repeat, type ScheduleDraft } from "./schedule-pattern"

type Props = { draft: ScheduleDraft; onChange(draft: AutomationDraft): void; disabled: boolean }

function Days({ draft, disabled, onChange }: Props) {
  const days = selectedDays(draft)
  return (
    <fieldset className="automation-days" disabled={disabled}>
      <legend>Run on</legend>
      {dayLabels.map((label, day) => (
        <Checkbox key={label} isDisabled={disabled} isSelected={days.includes(day)}
          onChange={selected => onChange(repeatAt(draft, "weekly", draft.localTime,
            selected ? [...days, day] : days.filter(value => value !== day)))}>
          {label}
        </Checkbox>
      ))}
    </fieldset>
  )
}

function Pattern({ draft, disabled, onChange, id }: Props & { id: string }) {
  const repeat = frequency(draft)
  const description = describeTiming(draft)
  function change(mode: Repeat) {
    onChange(repeatAt(draft, mode, draft.localTime, [1]))
  }
  return (
    <>
      <Checkbox isSelected={draft.scheduleEnabled !== false} isDisabled={disabled}
        onChange={scheduleEnabled => onChange({ ...draft, scheduleEnabled })}>Run on a schedule</Checkbox>
      <Field>
        <FieldLabel htmlFor={id + "-repeat"}>Repeat</FieldLabel>
        <NativeSelect id={id + "-repeat"} value={repeat} onChange={event => change(event.target.value as Repeat)}>
          <option value="daily">Every day</option>
          <option value="weekdays">Weekdays</option>
          <option value="weekly">Choose days</option>
          <option value="cron">Custom cron</option>
        </NativeSelect>
      </Field>
      {repeat === "weekly" && <Days draft={draft} disabled={disabled} onChange={onChange} />}
      {repeat === "cron" && (
        <Field>
          <FieldLabel htmlFor={id + "-cron"}>Cron expression</FieldLabel>
          <Input id={id + "-cron"} maxLength={160} required value={draft.cron ?? ""} autoComplete="off" autoCapitalize="none"
            spellCheck={false} aria-invalid={!description} aria-describedby={id + "-format " + id + "-description"}
            onChange={event => onChange({ ...draft, cron: event.target.value, repeat: "cron" } as ScheduleDraft)} />
          <p id={id + "-format"} className="connection-note">
            Minute · hour · day of month · month · day of week. For example, <code>0 9 * * MON-FRI</code> runs at 09:00 on weekdays.
            If you specify both day fields, either can match.
          </p>
        </Field>
      )}
      <p id={id + "-description"} role="status">
        {description || (!draft.localTime ? "Enter a local time." : repeat === "weekly" ? "Select at least one day." : "Enter a valid five-field cron expression.")}
      </p>
    </>
  )
}

export function ScheduleFields(props: Props & {
  id: string; zoneRef: RefObject<HTMLInputElement | null>; invalidZone: boolean
}) {
  const { draft, onChange, id, zoneRef, invalidZone } = props
  const repeat = frequency(draft)
  return (
    <div className="automation-frequency">
      <Pattern {...props} />
      <div className="automation-timing">
        {repeat !== "cron" && (
          <Field>
            <FieldLabel htmlFor={id + "-time"}>Local time (required)</FieldLabel>
            <Input id={id + "-time"} name="localTime" type="time" value={draft.localTime} required
              onChange={event => onChange(repeatAt(draft, repeat, event.target.value))} />
          </Field>
        )}
        <Field>
          <FieldLabel htmlFor={id + "-zone"}>IANA time zone (required)</FieldLabel>
          <Input ref={zoneRef} id={id + "-zone"} name="timeZone" type="text" value={draft.timeZone} autoCapitalize="none" spellCheck={false}
            aria-invalid={invalidZone || undefined} aria-describedby={invalidZone ? id + "-zone-hint " + id + "-error" : id + "-zone-hint"}
            required onChange={event => onChange({ ...draft, timeZone: event.target.value })} />
          <p id={id + "-zone-hint"} className="connection-note">For example, America/Toronto.</p>
        </Field>
      </div>
      <p className="connection-note">{draft.scheduleEnabled === false
        ? "This schedule is off. Run now remains available. Previews show times if enabled."
        : "Skipped local times don’t run. A repeated local time runs only once."}</p>
    </div>
  )
}
