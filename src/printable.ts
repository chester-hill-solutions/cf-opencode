/** One predicate for text that may be stored, hashed, or sent: tab and newline are allowed. */
import { backend } from "./blood/backend"

export function printable(value: string): boolean {
  return backend.printable(value)
}
