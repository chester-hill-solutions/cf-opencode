import type { Env } from "../../src/env"
import type { AgentRef } from "../../src/tenancy"
import { githubCodeResource } from "../../src/agent-github-code"
import { agentSettingsName } from "../../src/vault"

/** Seed one agent's code/publish connection through the internal Settings route. */
export async function putGithubCodeCredential(
  env: Env,
  agent: AgentRef,
  repository: string,
  token: string,
) {
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const current = await settings.fetch("https://settings/github/code")
  if (!current.ok) throw new Error("code connection status unavailable")
  const { revision } = await current.json() as { revision: string }
  const resource = githubCodeResource(repository)
  if (!resource) throw new Error("invalid fixture repository")
  const response = await settings.fetch("https://settings/github/code", {
    method: "POST",
    body: JSON.stringify({ expectedRevision: revision, action: "put", token, login: "fixture", resource }),
  })
  if (!response.ok) throw new Error("code connection fixture could not be saved")
  return await response.json() as { revision: string; connection: { login: string; resource: string; verifiedAt: number } }
}

/** Opt one synthetic code connection into review evidence comments. */
export async function enableGithubReviewEvidence(env: Env, agent: AgentRef) {
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const current = await settings.fetch("https://settings/github/code")
  if (!current.ok) throw new Error("code connection status unavailable")
  const { revision } = await current.json() as { revision: string }
  const response = await settings.fetch("https://settings/github/code", {
    method: "POST",
    body: JSON.stringify({ expectedRevision: revision, action: "evidence", enabled: true }),
  })
  if (!response.ok) throw new Error("review evidence opt-in fixture could not be saved")
  return await response.json() as { revision: string; reviewEvidence: boolean }
}
