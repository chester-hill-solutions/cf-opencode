/**
 * Which conversations get the agent's publish tools, and where the container
 * reaches them. The tools authenticate with the container's control token, so
 * this module only decides exposure; it holds no secret. The origin and key
 * rules run in blood/backend/agent_tool_config.blood.
 */
import { parseConversationKey } from "./tenancy"
import { githubConsentActive } from "./github-consent-mode"
import { baseBackend as backend } from "./blood/api-base"
import { agentToolToken, workspaceStatusToken } from "./agent-tool-token"

export interface AgentToolEnv {
  VAULT_GITHUB_CONSENT?: string
  AGENT_TOOLS_ORIGIN?: string
  AGENT_TOOLS_CONVERSATIONS?: string
  WORKSPACE_STATUS_ORIGIN?: string
}

export function workspaceStatusEnvironment(env: AgentToolEnv, key: string | undefined, controlToken: string | undefined): Record<string, string> {
  const origin = env.WORKSPACE_STATUS_ORIGIN
  if (!origin || !key || !controlToken) return {}
  if (!backend.workspaceStatusAllowed(origin, key)) return {}
  return {
    ABOITEAU_WORKSPACE_STATUS_ORIGIN: origin,
    ABOITEAU_WORKSPACE_STATUS_CONVERSATION: key,
    ABOITEAU_WORKSPACE_STATUS_TOKEN: workspaceStatusToken(controlToken),
  }
}

export function agentToolEnvironment(env: AgentToolEnv, key: string | undefined, controlToken: string | undefined): Record<string, string> {
  const origin = env.AGENT_TOOLS_ORIGIN
  if (!key || !controlToken || !origin) return {}
  if (!backend.agentToolAllowed(origin, env.AGENT_TOOLS_CONVERSATIONS ?? "", key)) return {}
  return {
    ABOITEAU_ORIGIN: origin,
    ABOITEAU_CONVERSATION: key,
    ABOITEAU_TOOL_TOKEN: agentToolToken(controlToken),
    ...(githubConsentActive(env) && parseConversationKey(key) ? { ABOITEAU_GITHUB_CONSENT: "1" } : {}),
  }
}
