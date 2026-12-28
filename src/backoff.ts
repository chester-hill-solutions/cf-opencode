import { baseBackend as backend } from "./blood/api-base"

/** Parse a Retry-After header into seconds, bounded. */
export function retryAfterSeconds(value: string | null, max = 30): number {
  const text = value?.trim()
  if (!text) return 1
  // A numeric zero retains its sign across Math.min, including a zero cap.
  const numeric = Number(text)
  if (numeric === 0) return Math.min(numeric, max)
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) return backend.retryAfterSeconds(text, max)
  const date = Date.parse(text)
  if (!Number.isFinite(date)) return 1
  const seconds = (date - Date.now()) / 1000
  if (seconds <= 0) return 1
  return backend.retryAfterSeconds(String(seconds), max)
}
