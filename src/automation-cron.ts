/**
 * Five-field local calendar expressions. No seconds, shell command or
 * deployment binding. Parsing, descriptions and matching run in
 * blood/backend/automation_cron.blood; the parsed masks are cached here so date
 * matching crosses the ABI with scalars only.
 */
import { policyBackend as backend } from "./blood/api-policy"

export function parseCron(expression: string) {
  const result = backend.cronParse(expression)
  if (!result.valid) throw new Error("Invalid five-field cron expression")
  const { monthsMask, daysMask, weekMask, either } = result
  return {
    description: result.description,
    minutes: result.minutes,
    matches(date: Date): boolean {
      return backend.cronMatchesMasks({
        monthsMask,
        daysMask,
        weekMask,
        either,
        month: date.getUTCMonth() + 1,
        day: date.getUTCDate(),
        weekday: date.getUTCDay(),
      })
    },
  }
}
