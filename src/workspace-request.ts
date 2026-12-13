import type { Env } from "./env"
import { requestPricing } from "./request-pricing"
import { agentSettingsName } from "./vault"
import type { AuthorizedWorkspace } from "./workspace-authorization"
import { workspaceFeatures } from "./workspace-features"

/** One verified workspace for one request. No fallback to global settings or a previous agent. */
export function workspaceRequest(env: Env, workspace: AuthorizedWorkspace) {
  const { agent } = workspace
  const features = workspaceFeatures(env, agent.tenantID)
  const pricing = requestPricing(env, path => env.SETTINGS.getByName(agentSettingsName(agent)).fetch("https://settings" + path))
  return { ...workspace, features, pricing }
}
export type WorkspaceRequest = ReturnType<typeof workspaceRequest>
