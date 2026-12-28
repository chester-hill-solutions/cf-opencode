/**
 * Rendering and parsing for OpenCode `form` questions.
 *
 * The agent can ask a question and block on the answer (`session.form.*`).
 * Permission prompts already had buttons; questions had no Slack surface at
 * all, so a run would sit waiting with nothing to click. These helpers are pure
 * so the card and the `!answer` parser can be tested without Slack/OpenCode.
 * The decisions run in blood/backend/slack_forms.blood.
 */
import { turnsBackend as backend } from "./blood/api-turns.js"

export interface FormOption {
  value: string
  label: string
  description?: string
}

export interface FormField {
  key: string
  type: "string" | "number" | "integer" | "boolean" | "multiselect" | "external" | string
  title?: string
  description?: string
  required?: boolean
  hidden?: boolean
  options?: FormOption[]
  custom?: boolean
  when?: { key: string; op: "eq" | "neq"; value: string | number | boolean }[]
  default?: FormValue
  minimum?: number | "Infinity" | "-Infinity" | "NaN"
  maximum?: number | "Infinity" | "-Infinity" | "NaN"
  minItems?: number
  maxItems?: number
  minLength?: number
  maxLength?: number
  placeholder?: string
  url?: string
}

export interface Form {
  id: string
  sessionID?: string
  title: string
  fields: FormField[]
}

export type FormValue = string | number | boolean | string[]
export type FormAnswer = Record<string, FormValue>

/** A field whose answer is written to the vault and never shown to the agent. */
export const SECRET_FIELD_PREFIX = "secret:"

export function isSecretField(field: { key: string }): boolean {
  return backend.isSecretField(field.key)
}

export function visibleFields(form: Form): FormField[] {
  return backend.visibleFields(form) as FormField[]
}

/** Human-readable question card, used both for `form.created` and `!answer` with no argument. */
export function describeForm(form: Form): string {
  return backend.describeSlackForm(form)
}

/** How to answer this particular form, appended to the card. */
export function answerHint(form: Form): string {
  return backend.slackAnswerHint(form)
}

export interface FormButton {
  text: string
  value: string
  style?: "primary" | "danger"
}

/**
 * Buttons for a form that a single tap can answer: one visible field with
 * options, or one boolean field. Multi-field forms need `!answer key=value`.
 */
export function formButtons(form: Form, limit = 10): FormButton[] {
  return backend.slackFormButtons(form, limit)
}

export type ParseResult = { ok: true; answer: FormAnswer } | { ok: false; error: string }

/**
 * Parse `!answer` input into a `form.reply` answer object.
 *
 * One visible field: the whole input is that field's value (option value, option
 * label, 1-based option number, or free text). Several fields: `key=value` pairs
 * separated by newlines, semicolons or commas.
 */
export function parseFormAnswer(form: Form, input: string): ParseResult {
  const result = backend.parseSlackFormAnswer(form, input)
  if (!result.ok) return { ok: false, error: result.error }
  return { ok: true, answer: result.answer as FormAnswer }
}

/** Short confirmation text after a successful reply/cancel. */
export function describeAnswer(answers: FormAnswer, fields: FormField[]): string {
  return backend.describeSlackFormAnswer(answers, fields)
}
