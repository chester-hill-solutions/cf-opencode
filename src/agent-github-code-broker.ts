import { githubAccountLogin, inspectGitHubRepository } from "@chester-hill-solutions/credential-catalog"
import {
  currentGithubAccess, githubCodeBrokerURL, githubRefusal, githubResponse, type GithubCommand,
} from "./agent-github"
import {
  agentGithubCodeSettings, parseGithubCodeConnection, readAgentGithubCode, writeAgentGithubCode,
} from "./agent-github-code"
import { readCredential } from "./credential-read"
import type { Env } from "./env"
import { logEvent } from "./log"
import type { AgentRef } from "./tenancy"
import { GITHUB_TOKEN_KEY } from "./vault"

interface CodeBroker {
  env: Env
  agent: AgentRef
  workspaceId: string
  command: GithubCommand
}

const stale = () => githubResponse(409, { error: "Reload the GitHub code connection before continuing." })
const denied = () => githubResponse(403, { error: "GitHub access denied." })
const unavailable = () => githubResponse(503, { error: "GitHub connection unavailable." })

function writeAccessUnknown() {
  return githubResponse(424, { error: "GitHub did not confirm contents read/write access to this repository." })
}

async function authorized(broker: CodeBroker) {
  return currentGithubAccess(broker.env, broker.agent, broker.command)
}

function brokerResponse(status: number, body: unknown) {
  if (status === 409) return stale()
  if (status >= 500) return unavailable()
  if (status === 200) {
    const parsed = parseGithubCodeConnection(body)
    return parsed ? githubResponse(200, parsed) : unavailable()
  }
  return denied()
}

function logChanged(broker: CodeBroker, revision: string | undefined, connected: boolean, operation: string) {
  logEvent("github.connection.changed", {
    workspaceId: broker.workspaceId, actorId: broker.command.authority.userID, revision, connected, operation,
  })
}

async function finishCodeWrite(broker: CodeBroker, response: Response, connected: boolean, operation: string) {
  const body = await response.json().catch(() => undefined)
  const result = brokerResponse(response.status, body)
  if (result.ok) {
    const stored = await result.clone().json().catch(() => undefined) as { revision?: string } | undefined
    logChanged(broker, stored?.revision, connected, operation)
  }
  return result
}

async function replaceCode(broker: CodeBroker, token: string, resource: string, expectedRevision: string) {
  const { env, agent } = broker
  const current = await readAgentGithubCode(env, agent)
  if (!current) return unavailable()
  if (current.revision !== expectedRevision) return stale()
  const account = await githubAccountLogin(token)
  if (!account.ok) return githubRefusal(account.reason)
  if (!await authorized(broker)) return stale()
  const repository = await inspectGitHubRepository(token, resource)
  if (!repository.ok) return githubRefusal(repository.reason)
  if (!repository.push) return writeAccessUnknown()
  if (!await authorized(broker)) return stale()
  const response = await writeAgentGithubCode(env, agent, { expectedRevision, action: "put", token, login: account.login, resource })
  return finishCodeWrite(broker, response, true, "github.code.connect")
}

async function connectedCodeWrite(broker: CodeBroker, expectedRevision: string): Promise<Response | undefined> {
  const current = await readAgentGithubCode(broker.env, broker.agent)
  if (!current) return unavailable()
  if (current.revision !== expectedRevision || !current.connection) return stale()
  if (!await authorized(broker)) return stale()
  return undefined
}

async function setReviewEvidence(broker: CodeBroker, expectedRevision: string, enabled: boolean) {
  const refused = await connectedCodeWrite(broker, expectedRevision)
  if (refused) return refused
  const response = await writeAgentGithubCode(broker.env, broker.agent, { expectedRevision, action: "evidence", enabled })
  return finishCodeWrite(broker, response, true, enabled ? "github.code.evidence_on" : "github.code.evidence_off")
}

async function removeCode(broker: CodeBroker, expectedRevision: string) {
  const refused = await connectedCodeWrite(broker, expectedRevision)
  if (refused) return refused
  const response = await writeAgentGithubCode(broker.env, broker.agent, { expectedRevision, action: "delete" })
  return finishCodeWrite(broker, response, false, "github.code.disconnect")
}

function logCodeUse(broker: CodeBroker, outcome: "ok" | "denied", revision: string) {
  logEvent("github.connection.use", {
    actorId: broker.command.authority.userID, operation: "github.code.verify", outcome, revision,
  })
}

async function verifyStoredCode(broker: CodeBroker, current: NonNullable<Awaited<ReturnType<typeof readAgentGithubCode>>>): Promise<Response | undefined> {
  const { env, agent } = broker
  const token = await readCredential(agentGithubCodeSettings(env, agent), GITHUB_TOKEN_KEY)
  if (!token) return githubResponse(424, { error: "GitHub code credential is unavailable. Connect or replace it." })
  if (!current.connection) return stale()
  const repository = await inspectGitHubRepository(token, current.connection.resource)
  if (!repository.ok) return githubRefusal(repository.reason)
  if (!repository.push) return writeAccessUnknown()
  if (!await authorized(broker)) return stale()
  const latest = await readAgentGithubCode(env, agent)
  if (!latest || latest.revision !== current.revision || latest.connection?.resource !== current.connection.resource) return stale()
  return undefined
}

async function checkCode(broker: CodeBroker, expectedRevision: string) {
  const current = await readAgentGithubCode(broker.env, broker.agent)
  if (!current) return unavailable()
  if (current.revision !== expectedRevision || !current.connection) return stale()
  const failure = await verifyStoredCode(broker, current)
  if (failure) {
    logCodeUse(broker, "denied", current.revision)
    return failure
  }
  logCodeUse(broker, "ok", current.revision)
  return githubResponse(200, { revision: current.revision, accessible: true, write: true })
}

export async function handleGithubCodeCommand(broker: CodeBroker, url: string): Promise<Response> {
  if (url !== githubCodeBrokerURL) return denied()
  const { command: { action } } = broker
  if (!await authorized(broker)) return denied()
  if (action.method === "GET") {
    const saved = await readAgentGithubCode(broker.env, broker.agent)
    return saved ? githubResponse(200, saved) : unavailable()
  }
  if (action.method === "PUT") return replaceCode(broker, action.token, action.resource, action.expectedRevision)
  if (action.method === "DELETE") return removeCode(broker, action.expectedRevision)
  if (action.method === "PATCH") return setReviewEvidence(broker, action.expectedRevision, action.reviewEvidence)
  if (action.method === "POST") return checkCode(broker, action.expectedRevision)
  return denied()
}
