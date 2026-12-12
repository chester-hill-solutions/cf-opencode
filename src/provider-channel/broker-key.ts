import { agentKeyPrefix, conversationKey, parseConversationKey, type AgentRef } from "../tenancy"

// Slash is outside the public Work key alphabet. Keep malformed private keys
// under the same isolation policy, and require an exact identity for access.
const prefix = "/broker-turn-"
const identifier = /^(chatcmpl-[a-f0-9]{64}|resp_[a-f0-9]{64})\.[a-f0-9-]{36}$/

export function isBrokerTurn(key?: string): boolean {
  const agent = parseConversationKey(key)
  return Boolean(agent && key?.startsWith(agentKeyPrefix(agent) + prefix))
}

export function brokerKey(agent: AgentRef, id: string, execution: string) {
  return conversationKey(agent, prefix + id + "." + execution)
}

export function brokerIdentity(key: string) {
  const agent = parseConversationKey(key)
  if (!agent || !isBrokerTurn(key)) throw new Error("Missing private conversation")
  const id = identifier.exec(key.slice(agentKeyPrefix(agent).length + prefix.length))?.[1]
  if (!id) throw new Error("Invalid private conversation")
  return { agent, id }
}
