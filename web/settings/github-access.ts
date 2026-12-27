import type { GithubCodeConnection, GithubConnection } from "../../src/agent-github-contract"
import { githubCallbackPath, githubCodePath, githubConnectionPath, githubStartPath } from "../shared/contracts/agent-github-contract"
import { parseWorkspaceRepositoryURL } from "../shared/contracts/workspace-repository"
import { ApiError } from "../shared/api"
import { agentApi } from "./agent-api"

export function connectionFailure(error: unknown, access: "metadata" | "code" = "metadata") {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400: return "Check the repository URL and connection details."
      case 403: return "Only an active workspace owner can use this connection."
      case 409: return "The connection or your access changed. Refresh the connection before continuing."
      case 422: return "GitHub rejected this credential. Check for expiry or revocation, then reconnect."
      case 424: return access === "code"
        ? "GitHub didn’t confirm Contents read/write access to this repository. Check the token permissions and repository."
        : "GitHub couldn’t confirm access. Check the repository and its permissions."
      case 429: return "GitHub rate limit reached. Wait before trying again."
    }
  }
  return "Couldn’t confirm the result. Check the saved connection before trying again."
}

export function validated(value: GithubConnection) {
  if (!value || typeof value.revision !== "string" || !value.revision) throw new Error()
  const { connection, app } = value
  if (app !== undefined && (typeof app.installURL !== "string" || !/^https:\/\/github\.com\/apps\/[a-z0-9-]+\/installations\/new$/.test(app.installURL))) throw new Error()
  if (connection !== null) validateIdentity(connection)
  return value
}

function validateLoginResource(login: unknown, resource: unknown) {
  const url = "https://github.com/" + resource
  if (typeof login !== "string" || !/^[a-z0-9_-]{1,39}$/i.test(login) ||
    typeof resource !== "string" || parseWorkspaceRepositoryURL(url) !== url) throw new Error()
}

function validateIdentity(connection: NonNullable<GithubConnection["connection"]>) {
  validateLoginResource(connection.login, connection.resource)
  const { expiresAt } = connection
  if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= 0 || expiresAt > 8.64e15)) throw new Error()
}

export function validatedCode(value: GithubCodeConnection) {
  if (!value || typeof value.revision !== "string" || !value.revision || !("connection" in value) ||
      typeof value.reviewEvidence !== "boolean") throw new Error()
  const { connection } = value
  if (connection === null) return value
  validateLoginResource(connection.login, connection.resource)
  if (!Number.isSafeInteger(connection.verifiedAt) || connection.verifiedAt <= 0) throw new Error()
  return value
}

export async function checkAccess(expectedRevision: string) {
  const check = await agentApi<{ revision: string; accessible: boolean }>(githubConnectionPath, { body: { expectedRevision } })
  if (check.revision !== expectedRevision || check.accessible !== true) throw new Error()
  return "GitHub returned repository metadata. This check doesn’t verify push access."
}

export async function checkCodeAccess(expectedRevision: string) {
  const check = await agentApi<{ revision: string; accessible: boolean; write: boolean }>(githubCodePath, { body: { expectedRevision } })
  if (check.revision !== expectedRevision || check.accessible !== true || check.write !== true) throw new Error()
  return "GitHub confirmed contents read/write access for this repository."
}

/** Only follow the provider's authorization endpoint for this deployment. */
export function authorizationURL(value: string, origin: string) {
  const url = new URL(value)
  if (url.origin !== "https://github.com" || url.pathname !== "/login/oauth/authorize" ||
    url.username || url.password || url.hash) throw new Error()
  checkParameters(url, origin)
  return url.href
}

function checkParameters(url: URL, origin: string) {
  const callbacks = url.searchParams.getAll("redirect_uri")
  if (callbacks.length !== 1 || callbacks[0] !== origin + githubCallbackPath) throw new Error()
  const states = url.searchParams.getAll("state")
  if (states.length !== 1 || !states[0] || url.searchParams.get("code_challenge_method") !== "S256") throw new Error()
  if (!url.searchParams.get("code_challenge") || !url.searchParams.get("client_id")) throw new Error()
  if (url.searchParams.get("scope") !== "offline_access" || url.searchParams.getAll("scope").length !== 1) throw new Error()
}

export async function startAuthorization(expectedRevision: string, repository: string, origin: string, signal: AbortSignal) {
  const { url } = await agentApi<{ url: string }>(githubStartPath, { body: { expectedRevision, repository }, signal })
  return authorizationURL(url, origin)
}

// The redirect is only a hint. Never infer a connection, scope or permission from a query.
export function returnMessage(hint: string, saved: GithubConnection) {
  switch (hint) {
    case "connected":
      return saved.connection?.expiresAt && saved.connection.expiresAt > Date.now()
        ? "GitHub App connection saved. Check repository access to verify it now."
        : "Couldn’t confirm a new GitHub App connection for this agent. Check the agent and try again."
    case "cancelled": return "GitHub authorization cancelled. You can try again."
    case "stale": return "The request expired or the connection changed. Review this agent’s saved access before retrying."
    case "unavailable": return "GitHub authorization is unavailable. Try again later or use a fine-grained token."
    case "failed": return "GitHub couldn’t confirm access. Check the account and select only the intended repository, then retry."
    default: return ""
  }
}
