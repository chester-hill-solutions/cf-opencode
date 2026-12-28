/** One predicate for text that may be stored, hashed, or sent: tab and newline are allowed. */
import { baseBackend as backend } from "./blood/api-base"

export function printable(value: string): boolean {
  return backend.printable(value)
}
