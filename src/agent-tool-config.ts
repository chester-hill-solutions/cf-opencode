/**
 * Which conversations get the agent's publish tools, and where the container
 * reaches them. The tools authenticate with the container's control token, so
 * this module only decides exposure; it holds no secret.
 */

import { parseConversationKey } from "./tenancy"
import { isBranchConversation } from "./conversation-key"
import { agentToolToken, workspaceStatusToken } from "./agent-tool-token"
import { githubConsentActive } from "./github-consent-mode"

export interface AgentToolEnv {
  VAULT_GITHUB_CONSENT?: string
  AGENT_TOOLS_ORIGIN?: string
  AGENT_TOOLS_CONVERSATIONS?: string
  WORKSPACE_STATUS_ORIGIN?: string
}

export function workspaceStatusEnvironment(env: AgentToolEnv, key: string | undefined, controlToken: string | undefined): Record<string, string> {
  const origin = env.WORKSPACE_STATUS_ORIGIN
  if (!origin || !/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(origin) || !key || !controlToken) return {}
  if (!/(?:^|:)[CDG][A-Z0-9]{1,63}:(?:dm|\d+\.\d+)$/.test(key)) return {}
  return { ABOITEAU_WORKSPACE_STATUS_ORIGIN: origin, ABOITEAU_WORKSPACE_STATUS_CONVERSATION: key,
    ABOITEAU_WORKSPACE_STATUS_TOKEN: workspaceStatusToken(controlToken) }
}

export function agentToolEnvironment(env: AgentToolEnv, key: string | undefined, controlToken: string | undefined): Record<string, string> {
  if (!key || !controlToken || !env.AGENT_TOOLS_ORIGIN || !/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(env.AGENT_TOOLS_ORIGIN)) return {}
  const allowed = (env.AGENT_TOOLS_CONVERSATIONS ?? "").split(",").map(value => value.trim()).filter(Boolean)
  if (isBranchConversation(key) || !allowed.includes(key)) return {}
  return {
    ABOITEAU_ORIGIN: env.AGENT_TOOLS_ORIGIN,
    ABOITEAU_CONVERSATION: key,
    ABOITEAU_TOOL_TOKEN: agentToolToken(controlToken),
    ...(githubConsentActive(env) && parseConversationKey(key) ? { ABOITEAU_GITHUB_CONSENT: "1" } : {}),
  }
}
