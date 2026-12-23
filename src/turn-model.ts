/** Model reference validation; the grammar runs in blood/backend/turn_model.blood. */
import { backend } from "./blood/backend"

export function isTurnModel(value: unknown): value is string {
  return backend.isTurnModel(value)
}

export class TurnModelUnavailable extends Error {
  constructor() { super("The requested model is unavailable in this workspace.") }
}
