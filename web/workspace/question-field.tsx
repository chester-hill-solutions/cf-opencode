import { useId, useState, type ReactNode } from "react"
import type { QuestionField } from "../../src/questions"
import { isSecretField, type FormValue } from "../../src/slack-forms"

type Choice = { value: string; label: string }
type SetValue = (value: FormValue | undefined) => void
type FieldProps = { field: QuestionField; value: FormValue | undefined; change: SetValue }

const booleanChoices = [{ value: "true", label: "Yes" }, { value: "false", label: "No" }]
function baseLabel(field: QuestionField): string {
  if (field.title) return field.title
  if (isSecretField(field)) return field.key.split(":").pop() ?? field.key
  return field.key
}

const displayLabel = (field: QuestionField) =>
  field.required ? `${baseLabel(field)} (required)` : baseLabel(field)

function FieldDescription({ id, field }: { id: string; field: QuestionField }) {
  return field.description ? <p id={id} className="connection-note">{field.description}</p> : null
}

function ChoiceField({ field, value, change }: FieldProps) {
  const id = useId()
  const choices = field.type === "boolean" ? booleanChoices : (field.options ?? [])
  const selected = value === undefined ? -1 : choices.findIndex((choice) => choice.value === String(value))
  function choose(index: number) {
    const option = choices[index]
    if (!option) return change(undefined)
    change(field.type === "boolean" ? option.value === "true" : option.value)
  }
  if (choices.length > 5) return (
    <div className="question-field">
      <label htmlFor={id}>{displayLabel(field)}</label>
      <FieldDescription id={`${id}-description`} field={field} />
      <select
        id={id}
        className="question-input"
        required={field.required}
        aria-describedby={field.description ? `${id}-description` : undefined}
        value={selected < 0 ? "" : selected}
        onChange={(event) => choose(event.target.value === "" ? -1 : Number(event.target.value))}
      >
        <option value="">Select an option</option>
        {choices.map((option, index) => <option key={option.value} value={index}>{option.label}</option>)}
      </select>
    </div>
  )
  const options: Choice[] = field.required ? choices : [...choices, { value: "", label: "Skip" }]
  return (
    <fieldset className="question-field" aria-describedby={field.description ? `${id}-description` : undefined}>
      <legend>{displayLabel(field)}</legend>
      <FieldDescription id={`${id}-description`} field={field} />
      {options.map((option, index) => (
        <label className="question-option" key={index}>
          <input type="radio" name={id} checked={selected === (index < choices.length ? index : -1)}
            required={field.required} onChange={() => choose(index)} />
          {option.label}
        </label>
      ))}
    </fieldset>
  )
}

function withChoice(selected: string[], option: string, checked: boolean) {
  return checked ? [...selected, option] : selected.filter((value) => value !== option)
}

function MultiField({ field, value, change }: FieldProps) {
  const id = useId()
  const selected = Array.isArray(value) ? value : []
  const choices = field.options ?? []
  const [custom, setCustom] = useState(() =>
    selected.filter((value) => !choices.some((option) => option.value === value)).join("\n"),
  )
  function changeCustom(text: string) {
    setCustom(text)
    const extras = text.split("\n").map((line) => line.trim()).filter(Boolean)
    const predefined = selected.filter((value) => choices.some((option) => option.value === value))
    change([...new Set([...predefined, ...extras])])
  }
  return (
    <fieldset className="question-field" aria-describedby={field.description ? `${id}-description` : undefined}>
      <legend>{displayLabel(field)}</legend>
      <FieldDescription id={`${id}-description`} field={field} />
      {choices.map((option) => (
        <label className="question-option" key={option.value}>
          <input type="checkbox" checked={selected.includes(option.value)}
            onChange={(event) => change(withChoice(selected, option.value, event.target.checked))} />
          {option.label}
        </label>
      ))}
      {field.custom && (
        <div className="question-field">
          <label htmlFor={`${id}-custom`}>Other options, one per line</label>
          <textarea id={`${id}-custom`} className="question-input" value={custom}
            onChange={(event) => changeCustom(event.target.value)} />
        </div>
      )}
    </fieldset>
  )
}

function numberConstraints(field: QuestionField) {
  return {
    step: field.type === "integer" ? 1 : "any",
    min: typeof field.minimum === "number" ? field.minimum : undefined,
    max: typeof field.maximum === "number" ? field.maximum : undefined,
  }
}

function FieldFrame({ field, children }: {
  field: QuestionField
  children: (id: string, describedBy: string | undefined) => ReactNode
}) {
  const id = useId()
  const describedBy = field.description ? `${id}-description` : undefined
  return (
    <div className="question-field">
      <label htmlFor={id}>{displayLabel(field)}</label>
      <FieldDescription id={`${id}-description`} field={field} />
      {children(id, describedBy)}
    </div>
  )
}

function NumberField({ field, value, change }: FieldProps) {
  return (
    <FieldFrame field={field}>{(id, describedBy) => (
      <input id={id} className="question-input" type="number" value={String(value ?? "")}
        aria-describedby={describedBy} required={field.required} {...numberConstraints(field)}
        onChange={(event) => change(event.target.value === "" ? undefined : event.target.valueAsNumber)} />
    )}</FieldFrame>
  )
}

function SecretField({ field, value, change }: FieldProps) {
  return (
    <FieldFrame field={field}>{(id, describedBy) => (<>
      <input id={id} className="question-input" type="password" value={String(value ?? "")}
        aria-describedby={describedBy} required={field.required} placeholder={field.placeholder}
        minLength={field.minLength} maxLength={field.maxLength}
        autoComplete="new-password" autoCapitalize="off" autoCorrect="off" spellCheck={false}
        onChange={(event) => change(event.target.value === "" ? undefined : event.target.value)} />
      <p className="connection-note">Stored in the encrypted vault; the agent receives a reference, not the value.</p>
    </>)}</FieldFrame>
  )
}

function TextField({ field, value, change }: FieldProps) {
  const choices = field.options ?? []
  return (
    <FieldFrame field={field}>{(id, describedBy) => (<>
      <input id={id} className="question-input" type="text" value={String(value ?? "")}
        aria-describedby={describedBy} required={field.required} placeholder={field.placeholder}
        minLength={field.minLength} maxLength={field.maxLength}
        list={choices.length ? `${id}-choices` : undefined}
        onChange={(event) => change(event.target.value === "" ? undefined : event.target.value)} />
      {choices.length > 0 && (
        <datalist id={`${id}-choices`}>{choices.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}</datalist>
      )}
    </>)}</FieldFrame>
  )
}

export function QuestionFieldInput(props: FieldProps) {
  const { field } = props
  if (field.type === "multiselect") return <MultiField {...props} />
  if (field.type === "boolean" || (field.options?.length && !field.custom)) return <ChoiceField {...props} />
  if (field.type === "number" || field.type === "integer") return <NumberField {...props} />
  if (isSecretField(field)) return <SecretField {...props} />
  return <TextField {...props} />
}
