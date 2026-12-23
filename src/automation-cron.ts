/**
 * Five-field local calendar expressions. No seconds, shell command or
 * deployment binding. Parsing, descriptions and matching run in
 * blood/backend/automation_cron.blood.
 */
import { backend } from "./blood/backend"

export function parseCron(expression: string) {
  const result = backend.cronParse(expression)
  if (!result.valid) throw new Error("Invalid five-field cron expression")
  return {
    description: result.description,
    minutes: result.minutes,
    matches(date: Date): boolean {
      return backend.cronMatches(expression, date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCDay())
    },
  }
}
