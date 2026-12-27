/** Durable close intent. No prompts, credentials, or financial authority. The record guard runs in blood/backend/idle_state.blood. */
import { workBackend as backend } from "../blood/api-work"

export interface ContainerIdleRecord {
  version: 1
  id: string
  generation: string
  dueAt: number
  phase: "waiting" | "closing"
  /** When the intent first appeared, so a repeated use cannot postpone it forever. */
  createdAt?: number
}

export function isContainerIdleRecord(value: unknown): value is ContainerIdleRecord {
  return backend.isContainerIdleRecord(value)
}
