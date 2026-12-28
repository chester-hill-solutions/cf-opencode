import type { QuestionField } from "../../src/questions"
import type { FormAnswer, FormValue } from "../../src/slack-forms"
import { isSecretField } from "../shared/contracts/slack-forms"

export function getValue(values: FormAnswer, key: string): FormValue | undefined {
  return Object.hasOwn(values, key) ? values[key] : undefined
}

export function defaults(fields: QuestionField[]): FormAnswer {
  return Object.fromEntries(fields.flatMap(({ key, default: value }) =>
    value === undefined || isSecretField({ key }) ? [] : [[key, value]],
  ))
}

export function visibleQuestionFields(fields: QuestionField[], values: FormAnswer) {
  return fields.filter((field) =>
    (field.when ?? []).every(({ key, op, value }) => {
      const current = getValue(values, key)
      return op === "eq" ? current === value : current !== value
    }),
  )
}

export function isAnswerable(field: QuestionField) {
  return ["string", "boolean", "number", "integer", "multiselect"].includes(field.type)
}

function selectionError(field: QuestionField, value: string[]): string | undefined {
  const label = field.title ?? field.key
  if (typeof field.minItems === "number" && value.length < field.minItems) {
    return `Select at least ${field.minItems} options for ${label}.`
  }
  if (typeof field.maxItems === "number" && value.length > field.maxItems) {
    return `Select at most ${field.maxItems} options for ${label}.`
  }
  return undefined
}

export function questionValues(fields: QuestionField[], values: FormAnswer): { answer: FormAnswer } | { error: string } {
  const entries: [string, FormValue][] = []
  for (const field of fields.filter(isAnswerable)) {
    const value = getValue(values, field.key)
    if (value === undefined || (Array.isArray(value) && !value.length)) {
      if (field.required) return { error: `Enter an answer for ${field.title ?? field.key}.` }
      continue
    }
    if (Array.isArray(value)) {
      const error = selectionError(field, value)
      if (error) return { error }
    }
    entries.push([field.key, value])
  }
  return { answer: Object.fromEntries(entries) }
}
