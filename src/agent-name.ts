import { workBackend } from "./blood/api-work"
import { MAX_AGENT_NAME_LENGTH, agentNameControl, agentNameContent } from "./agent-name-contract"

export { MAX_AGENT_NAME_LENGTH }

/** Display labels only. Never construct a key, grant, or credential path from a name. */
export function normalizeAgentName(value: unknown): string | undefined {
  if (typeof value !== "string") return
  // Test raw UTF-16 before NFC or TextEncoder can obscure lone surrogates.
  const hasControl = agentNameControl.test(value)
  if (!workBackend.agentNameAcceptsRaw(hasControl)) return
  const nfc = value.normalize("NFC")
  const hasContent = agentNameContent.test(nfc)
  return workBackend.agentName(nfc, hasContent, MAX_AGENT_NAME_LENGTH)
}
