/**
 * Capability routes for repository commits, triage and other scoped agent tools.
 *
 * Authentication is the container's control token, which the Worker generated
 * for this conversation and the OpenCode server already receives. The token
 * never reaches the agent's shell, and the master API token is not involved.
 *
 * Route/method/auth precedence, triage request validation, GitHub response
 * interpretation, verification plans, Priority outcomes, publish gates and
 * reply bodies run in blood/backend/agent_tools.blood. TypeScript keeps token
 * hashing, fetch/control-port I/O, bounded response reading and orchestration.
 */

import { agentCredentialConsentPath } from "../agent-credential-consent"
import { proposeTurnExtension, type ExtensionHost } from "./turn-extension-tool"
import { agentToolToken } from "../agent-tool-token"
import { agentToolsBackend as backend } from "../blood/api-agent-tools"
import { bearerAuthorized } from "../control-auth"
import { readBoundedJsonResponse } from "../http-json"
import {
  priorityVariables, PRIORITY_QUERY, renderTriageComment, shouldSuggest,
  type PriorityOutcome, type Triage,
} from "../issue-triage-report"
import { logEvent } from "../log"
import type { WorkspaceRepositoryBinding } from "../workspace-repository"

const constants = backend.agentToolsConstants()
const extensionPath = "/agent/turn-extension"
export const AGENT_CREDENTIAL_CONSENT_PATH = agentCredentialConsentPath

export const AGENT_TRIAGE_PATH = constants.triagePath as "/agent/triage"
export const AGENT_PUBLISH_PATH = constants.publishPath as "/agent/publish"
export const AGENT_CODE_CHAT_PATH = constants.codeChatPath as "/agent/code-chat"
export const AGENT_COMMIT_PATH = constants.commitPath as "/agent/commit"
export const AGENT_CREDENTIAL_USE_PATH = constants.credentialUsePath as "/agent/credential-use"

const GITHUB_API = constants.githubApi

export function isAgentToolPath(path: string): boolean {
  return path === extensionPath || path === AGENT_CREDENTIAL_CONSENT_PATH || backend.agentToolsPath(path)
}

export interface AgentToolPorts {
  extension?: ExtensionHost
  controlToken: string | undefined
  binding: () => Promise<WorkspaceRepositoryBinding | undefined>
  token: (repository: string) => Promise<string | undefined>
  /** Best-effort delivery to the team's code channel. */
  notify: (text: string) => Promise<boolean>
  /** The warm container's control port, reached only through the admission lock. */
  useWarm: <T>(task: () => Promise<T>) => Promise<T>
  control: () => { fetch: (input: string, init?: RequestInit) => Promise<Response> }
  /** Forward one credential-use request to the Settings broker. */
  credential?: (body: string) => Promise<Response>
  /** Forward one fixed GitHub inspection consent action with the conversation's verified session. */
  credentialConsent?: (body: string) => Promise<Response>
}

interface ReplyPlan {
  status: number
  body: unknown
  cacheControl?: string
  allow?: string
}

const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } })

function agentToolReply(plan: ReplyPlan): Response {
  if (plan.allow) return new Response(null, { status: plan.status, headers: { allow: plan.allow } })
  return Response.json(plan.body, {
    status: plan.status,
    headers: { "cache-control": plan.cacheControl ?? constants.cacheControl },
  })
}

function authorized(request: Request, ports: AgentToolPorts): boolean {
  return Boolean(ports.controlToken) && bearerAuthorized(request.headers.get("authorization"), agentToolToken(ports.controlToken ?? ""))
}

export async function handleAgentTool(request: Request, path: string, ports: AgentToolPorts): Promise<Response> {
  const gate = backend.agentToolsDispatch({ method: request.method, path, authorized: authorized(request, ports) })
  if (gate.action === "respond") return agentToolReply(gate)
  if (path === extensionPath) return extensionReply(request, ports)
  if (gate.route === "publish") return reply({
    code: "WORKSPACE_PUBLICATION_REVIEW_REQUIRED",
    error: "Open Review in Work. An authorized reviewer must inspect and approve the exact revision before publishing a draft pull request.",
  }, 409)
  if (path === AGENT_CREDENTIAL_CONSENT_PATH) return credentialConsent(request, ports)
  if (gate.route === "code-chat") return postComment(request, ports)
  if (gate.route === "commit") return commitWorkspace(request, ports)
  if (gate.route === "credential-use") return credentialUse(request, ports)
  return publishTriage(request, ports)
}

async function extensionReply(request: Request, ports: AgentToolPorts) {
  const pending = ports.extension && await proposeTurnExtension(ports.extension, request, ports.controlToken).catch(() => false)
  return pending ? reply({ status: "pending" }, 202) : reply({ error: "extension unavailable" }, 409)
}

async function commitWorkspace(request: Request, ports: AgentToolPorts): Promise<Response> {
  const body = await request.text()
  const plan = backend.agentToolsCommitPlan({ bodyBytes: new TextEncoder().encode(body).byteLength })
  if (plan.action === "respond") return agentToolReply(plan)
  try {
    const response = await ports.useWarm(() => ports.control().fetch(plan.request.url, {
      method: plan.request.method,
      headers: { "content-type": plan.request.contentType },
      body,
      signal: AbortSignal.timeout(plan.request.timeoutMs),
    }))
    const value = await readBoundedJsonResponse(response, plan.jsonLimit, plan.readTimeoutMs).catch(() => undefined)
    return reply(value ?? { error: plan.missingError }, response.status)
  } catch { return agentToolReply(plan.notWarm) }
}

async function credentialUse(request: Request, ports: AgentToolPorts): Promise<Response> {
  const credential = ports.credential
  if (!credential) {
    return agentToolReply(backend.agentToolsCredentialUnavailable())
  }
  const body = await request.text()
  const plan = backend.agentToolsCredentialPlan({ available: true, bodyBytes: new TextEncoder().encode(body).byteLength })
  if (plan.action === "respond") return agentToolReply(plan)
  return credential(body)
}

async function credentialConsent(request: Request, ports: AgentToolPorts): Promise<Response> {
  if (!ports.credentialConsent) return reply({ error: "credential consent is unavailable" }, 503)
  const body = await request.text()
  if (new TextEncoder().encode(body).byteLength > 8 * 1024) {
    return reply({ error: "request is too large" }, 413)
  }
  return ports.credentialConsent(body)
}

async function postComment(request: Request, ports: AgentToolPorts): Promise<Response> {
  const input = await request.json().catch(() => undefined)
  const plan = backend.agentToolsCodeChatPlan({ input: input ?? null })
  if (plan.action === "respond") return agentToolReply(plan)
  const delivered = await ports.notify(plan.text)
  return agentToolReply(delivered ? plan.delivered : plan.failed)
}

type TriageRequest = { repository: string; issue: number; triage: Triage; ref?: string }

function readTriageRequest(value: unknown): TriageRequest | string {
  const result = backend.agentToolsTriageRequest({ value: value ?? null })
  if (!result.ok) return result.error
  return result.request
}

async function githubJSON(method: string, url: string, token: string, body?: unknown): Promise<{ ok: boolean; status: number; value: unknown }> {
  const plan = backend.agentToolsGithubRequest({
    method, url, token,
    hasBody: body !== undefined,
    body: body ?? null,
  })
  const response = await fetch(plan.url, {
    method: plan.method,
    headers: plan.headers,
    signal: AbortSignal.timeout(plan.timeoutMs),
    ...(plan.hasBody ? { body: plan.body ?? "" } : {}),
  })
  const value = response.ok ? await readBoundedJsonResponse(response, plan.jsonLimit, plan.readTimeoutMs).catch(() => undefined) : undefined
  if (!response.ok) await response.body?.cancel().catch(() => {})
  return { ok: response.ok, status: response.status, value }
}

async function graphql(token: string, query: string, variables: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  const result = await githubJSON("POST", `${GITHUB_API}/graphql`, token, { query, variables })
  return (result.value as { data?: Record<string, unknown> } | undefined)?.data
}

/** One tree read bounds every cited path; line counts are fetched per section. */
async function readTree(repository: string, ref: string, token: string): Promise<{ paths: Set<string>; truncated: boolean } | undefined> {
  const plan = backend.agentToolsTreePlan({ repository, ref })
  const result = await githubJSON("GET", plan.url, token)
  const parsed = backend.agentToolsTreeResult({ ok: result.ok, value: result.value ?? null })
  if (!parsed.available) return
  return { paths: new Set(parsed.paths), truncated: parsed.truncated }
}

async function readLineCount(repository: string, ref: string, path: string, token: string): Promise<number | undefined> {
  const plan = backend.agentToolsLineCountPlan({ repository, ref, path })
  const result = await githubJSON("GET", plan.url, token)
  const parsed = backend.agentToolsLineCountResult({ ok: result.ok, value: result.value ?? null })
  return parsed.available ? parsed.lines : undefined
}

type PriorityIDs = { issueID: string; fieldID: string; optionID: string }

async function priorityIDs(repository: string, issue: number, priority: string, token: string): Promise<PriorityIDs | undefined> {
  const plan = backend.agentToolsPriorityIdsPlan({ repository, issue })
  const data = await graphql(token, plan.query, plan.variables)
  const parsed = backend.agentToolsPriorityIdsResult({ value: { data: data ?? null }, priority })
  return parsed.ok ? { issueID: parsed.issueID, fieldID: parsed.fieldID, optionID: parsed.optionID } : undefined
}

async function storedPriority(repository: string, issue: number, token: string): Promise<string | undefined> {
  const plan = backend.agentToolsStoredPriorityPlan({ repository, issue })
  const data = await graphql(token, plan.query, plan.variables)
  const parsed = backend.agentToolsStoredPriorityResult({ value: { data: data ?? null } })
  return parsed.present ? parsed.priority : undefined
}

async function writePriority(repository: string, issue: number, triage: Triage, token: string): Promise<PriorityOutcome> {
  const start = backend.agentToolsPriorityStart({ priority: triage.priority })
  if (start.action === "outcome") return start.outcome
  const ids = await priorityIDs(repository, issue, start.priority, token)
  if (!ids) {
    const failure = backend.agentToolsPriorityFailure({})
    logEvent(failure.event, { repository, issue })
    return failure.outcome
  }
  const suggest = shouldSuggest(triage)
  await graphql(token, PRIORITY_QUERY, priorityVariables({ ...ids, triage, suggest }))
  const afterWrite = backend.agentToolsPriorityAfterWrite({ suggest })
  if (afterWrite.action === "outcome") return afterWrite.outcome
  const stored = await storedPriority(repository, issue, token)
  return backend.agentToolsPriorityOutcome({ target: start.priority, stored: stored ?? null }).outcome
}

async function upsertComment(repository: string, issue: number, body: string, token: string): Promise<string | undefined> {
  const viewer = await githubJSON("GET", `${GITHUB_API}/user`, token)
  const login = backend.agentToolsViewerLogin({ value: viewer.value ?? null })
  if (!login.found) return
  const listedPlan = backend.agentToolsCommentPlan({
    repository, issue, login: login.login, listedValue: [],
  })
  const listed = await githubJSON("GET", `${listedPlan.url}?per_page=100`, token)
  const plan = backend.agentToolsCommentPlan({
    repository, issue, login: login.login, listedValue: listed.value ?? null,
  })
  const result = plan.action === "patch"
    ? await githubJSON("PATCH", plan.url, token, { body })
    : await githubJSON("POST", plan.url, token, { body })
  const parsed = backend.agentToolsCommentResult({ value: result.value ?? null })
  return parsed.url ?? undefined
}

async function verifiedSections(triage: Triage, repository: string, ref: string, token: string) {
  const tree = await readTree(repository, ref, token)
  if (!tree) return
  const treePaths = [...tree.paths]
  const first = backend.agentToolsVerifyFirst({ triage, treePaths, truncated: tree.truncated })
  const measured = await Promise.all(first.measurePaths.map(async (path) => {
    const lineCount = await readLineCount(repository, ref, path, token)
    return { path, lineCount: lineCount ?? null }
  }))
  return backend.agentToolsVerifySecond({
    triage: first.triage,
    treePaths,
    firstDropped: first.dropped,
    measured,
    truncated: tree.truncated,
  })
}

function triageNotice(input: { repository: string; issue: number; priority: string | null; commentURL: string; body: string }): string {
  return backend.agentToolsTriageNotice(input)
}

type PublishPreflight =
  | { ok: true; token: string; ref: string }
  | { ok: false; reply: ReplyPlan }

type VerifiedTriage = { triage: Triage; dropped: { path: string }[]; truncated: boolean }

async function publishPreflight(input: TriageRequest, ports: AgentToolPorts): Promise<PublishPreflight> {
  const binding = await ports.binding()
  const bindingGate = backend.agentToolsPublishBinding({
    bindingPresent: Boolean(binding),
    bindingRepository: binding?.repository ?? null,
    requestRepository: input.repository,
  })
  if (bindingGate.action === "respond") return { ok: false, reply: bindingGate }
  const token = await ports.token(input.repository)
  if (!token) return { ok: false, reply: backend.agentToolsPublishTokenMissing() }
  const tokenGate = backend.agentToolsPublishToken({ tokenPresent: true })
  if (tokenGate.action === "respond") return { ok: false, reply: tokenGate }
  const refGate = backend.agentToolsPublishRef({
    requestRef: input.ref ?? null,
    baseCommit: binding?.baseCommit ?? null,
  })
  if (refGate.action === "respond") return { ok: false, reply: refGate }
  return { ok: true, token, ref: refGate.ref }
}

async function publishVerified(
  input: TriageRequest,
  preflight: { token: string; ref: string },
  verified: VerifiedTriage,
  ports: AgentToolPorts,
): Promise<Response> {
  const priority = await writePriority(input.repository, input.issue, verified.triage, preflight.token)
  const body = renderTriageComment(verified.triage, { repository: input.repository, ref: preflight.ref, priorityOutcome: priority })
  const url = await upsertComment(input.repository, input.issue, body, preflight.token)
  const result = backend.agentToolsPublishResult({
    comment: url ?? null,
    priority,
    dropped: verified.dropped.map(section => section.path),
    truncated: verified.truncated,
  })
  if (result.action === "respond") return agentToolReply(result)
  await ports.notify(triageNotice({
    repository: input.repository,
    issue: input.issue,
    priority: verified.triage.priority,
    commentURL: url ?? "",
    body,
  }))
  logEvent("agent.triage.published", { repository: input.repository, issue: input.issue, priority, dropped: verified.dropped.length })
  return agentToolReply(result)
}

async function publishTriage(request: Request, ports: AgentToolPorts): Promise<Response> {
  const input = readTriageRequest(await request.json().catch(() => undefined))
  if (typeof input === "string") return reply({ error: input }, 400)
  const preflight = await publishPreflight(input, ports)
  if (!preflight.ok) return agentToolReply(preflight.reply)
  const verified = await verifiedSections(input.triage, input.repository, preflight.ref, preflight.token)
  if (!verified) return agentToolReply(backend.agentToolsPublishTreeMissing({}))
  return publishVerified(input, preflight, verified, ports)
}
