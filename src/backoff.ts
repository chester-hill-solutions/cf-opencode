/** Retry-After parsing. The decision runs in blood/backend/backoff.blood. */
import { backend } from "./blood/backend"

/** Parse a Retry-After header into seconds, bounded. */
export function retryAfterSeconds(value: string | null, max = 30): number {
  return backend.retryAfterSeconds(value ?? "", max)
}
