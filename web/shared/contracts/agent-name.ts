import { MAX_AGENT_NAME_LENGTH, agentNameControl, agentNameContent } from "../../../src/agent-name-contract"

export { MAX_AGENT_NAME_LENGTH }

/** Display labels only. Never construct a key, grant, or credential path from a name. */
export function normalizeAgentName(value: unknown): string | undefined {
  if (typeof value !== "string" || agentNameControl.test(value)) return
  const name = value.normalize("NFC").trim().replace(/\s+/gu, " ")
  if (!name || Array.from(name).length > MAX_AGENT_NAME_LENGTH || !agentNameContent.test(name)) return
  return name
}
