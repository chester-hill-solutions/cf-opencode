import type { DecisionEnv } from "../decision"
import { memoryShadowFor, type ConversationMemoryShadow } from "./memory-shadow"
import { permissionShadowFor, type ConversationPermissionShadow } from "./permission-shadow"

/**
 * The two post-turn review surfaces, configured together because they share the
 * same provider and the same rule: decide, record, act on nothing.
 *
 * Grouping them keeps the conversation lifecycle from growing a field, a
 * factory call and a `/debug` line per review, which is how the injection points
 * for "something the model said" turn into a second brain.
 */
export interface ConversationShadows {
  memory: ConversationMemoryShadow
  permission: ConversationPermissionShadow
}

export type { ConversationMemoryShadow, ConversationPermissionShadow }

export function conversationShadows(
  storage: DurableObjectStorage,
  env: DecisionEnv,
): ConversationShadows {
  return { memory: memoryShadowFor(storage, env), permission: permissionShadowFor(storage, env) }
}
