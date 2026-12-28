import { agentKeyPrefix, conversationKey, type AgentRef } from "../tenancy"
import { channelRoutes } from "../blood/api-channel-routes"
import { imagesBackend } from "../blood/api-images"
import { conversationInternetBackend } from "../blood/api-conversation-internet"

const { brokerPrefix, missingBroker, invalidBroker } = channelRoutes.defaults

// Keep malformed private keys isolated even when they cannot authorize a call.
export function isBrokerTurn(key?: string): boolean {
  return imagesBackend.imagesBrokerTurn({ key }).broker
}

export function brokerKey(agent: AgentRef, id: string, execution: string) {
  return conversationKey(agent, brokerPrefix + id + "." + execution)
}

export function brokerIdentity(key: string) {
  const { agent, broker } = conversationInternetBackend.conversationInternetKeyPlan({ key })
  if (!agent || !broker) throw new Error(missingBroker)
  const id = channelRoutes.brokerId(key.slice(agentKeyPrefix(agent).length + brokerPrefix.length))
  if (!id) throw new Error(invalidBroker)
  return { agent, id }
}
