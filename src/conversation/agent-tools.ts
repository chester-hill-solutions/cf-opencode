/**
 * Capability routes for repository commits, triage and other scoped agent tools.
 *
 * Authentication is the container's control token, which the Worker generated
 * for this conversation and the OpenCode server already receives. The token
 * never reaches the agent's shell, and the master API token is not involved.
 */

import { agentCredentialConsentPath } from "../agent-credential-consent"
import { proposeTurnExtension, type ExtensionHost } from "./turn-extension-tool"
import { agentToolToken } from "../agent-tool-token"
import { codeChatText } from "../code-chat"
import { bearerAuthorized } from "../control-auth"
import { readBoundedJsonResponse } from "../http-json"
import {
  parseTriage, priorityVariables, PRIORITY_QUERY, renderTriageComment, shouldSuggest, verifySections,
  type PriorityOutcome, type Triage,
} from "../issue-triage-report"
import { logEvent } from "../log"
import { printable } from "../printable"
import type { WorkspaceRepositoryBinding } from "../workspace-repository"

const extensionPath = "/agent/turn-extension"
export const AGENT_TRIAGE_PATH = "/agent/triage"
export const AGENT_PUBLISH_PATH = "/agent/publish"
export const AGENT_CODE_CHAT_PATH = "/agent/code-chat"
export const AGENT_COMMIT_PATH = "/agent/commit"
export const AGENT_CREDENTIAL_USE_PATH = "/agent/credential-use"
export const AGENT_CREDENTIAL_CONSENT_PATH = agentCredentialConsentPath

const GITHUB_API = "https://api.github.com"
const JSON_LIMIT = 64 * 1024

export function isAgentToolPath(path: string): boolean {
  return path === extensionPath || path === AGENT_TRIAGE_PATH || path === AGENT_PUBLISH_PATH || path === AGENT_CODE_CHAT_PATH ||
    path === AGENT_COMMIT_PATH || path === AGENT_CREDENTIAL_USE_PATH || path === AGENT_CREDENTIAL_CONSENT_PATH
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

const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } })

function authorized(request: Request, ports: AgentToolPorts): boolean {
  return Boolean(ports.controlToken) && bearerAuthorized(request.headers.get("authorization"), agentToolToken(ports.controlToken ?? ""))
}

export async function handleAgentTool(request: Request, path: string, ports: AgentToolPorts): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } })
  if (!authorized(request, ports)) return reply({ error: "unauthorized" }, 401)
  if (path === extensionPath) return extensionReply(request, ports)
  if (path === AGENT_PUBLISH_PATH) return reply({
    code: "WORKSPACE_PUBLICATION_REVIEW_REQUIRED",
    error: "Open Review in Work. An authorized reviewer must inspect and approve the exact revision before publishing a draft pull request.",
  }, 409)
  if (path === AGENT_CODE_CHAT_PATH) return postComment(request, ports)
  if (path === AGENT_COMMIT_PATH) return commitWorkspace(request, ports)
  if (path === AGENT_CREDENTIAL_USE_PATH) return credentialUse(request, ports)
  if (path === AGENT_CREDENTIAL_CONSENT_PATH) return credentialConsent(request, ports)
  return publishTriage(request, ports)
}

async function extensionReply(request: Request, ports: AgentToolPorts) {
  const pending = ports.extension && await proposeTurnExtension(ports.extension, request, ports.controlToken).catch(() => false)
  return pending ? reply({ status: "pending" }, 202) : reply({ error: "extension unavailable" }, 409)
}

async function commitWorkspace(request: Request, ports: AgentToolPorts): Promise<Response> {
  const body = await request.text()
  if (new TextEncoder().encode(body).byteLength > 32 * 1024) return reply({ error: "commit request is too large" }, 413)
  try {
    const response = await ports.useWarm(() => ports.control().fetch("http://container/workspace/commit", {
      method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(30_000),
    }))
    const value = await readBoundedJsonResponse(response, JSON_LIMIT, 5_000).catch(() => undefined)
    return reply(value ?? { error: "the commit did not answer" }, response.status)
  } catch { return reply({ error: "the workspace is not warm" }, 503) }
}

async function credentialUse(request: Request, ports: AgentToolPorts): Promise<Response> {
  if (!ports.credential) return reply({ error: "credential use is unavailable" }, 503)
  const body = await request.text()
  if (new TextEncoder().encode(body).byteLength > 300 * 1024) {
    return reply({ error: "request is too large" }, 413)
  }
  return ports.credential(body)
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
  const input = await request.json().catch(() => undefined) as { text?: unknown } | undefined
  const text = typeof input?.text === "string" ? input.text.trim() : ""
  if (!text || text.length > 3_500 || !printable(text)) return reply({ error: "text must be 1-3500 printable characters" }, 400)
  return await ports.notify(text) ? reply({ posted: true }) : reply({ error: "code chat delivery failed" }, 502)
}

type TriageRequest = { repository: string; issue: number; triage: Triage; ref?: string }

function issueNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function readRef(value: unknown): { ok: true; ref?: string } | { ok: false } {
  if (value === undefined) return { ok: true }
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value) ? { ok: true, ref: value } : { ok: false }
}

const REQUEST_KEYS = ["repository", "issue", "triage", "ref"]

function requestRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  const input = value as Record<string, unknown>
  return Object.keys(input).every(key => REQUEST_KEYS.includes(key)) ? input : undefined
}

function readTriageRequest(value: unknown): TriageRequest | string {
  const input = requestRecord(value)
  if (!input) return "invalid request"
  const repository = typeof input.repository === "string" ? input.repository.toLowerCase() : undefined
  const issue = issueNumber(input.issue)
  if (!repository || !issue) return "repository and issue are required"
  const ref = readRef(input.ref)
  if (ref.ok === false) return "ref must be a full commit SHA"
  const parsed = parseTriage(input.triage)
  if (parsed.ok === false) return parsed.error
  return { repository, issue, triage: parsed.triage, ...(ref.ref ? { ref: ref.ref } : {}) }
}

function repoPath(repository: string): string {
  return new URL(repository).pathname.slice(1)
}

async function githubJSON(method: string, url: string, token: string, body?: unknown): Promise<{ ok: boolean; status: number; value: unknown }> {
  const response = await fetch(url, {
    method,
    headers: {
      accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "Aboiteau-Ticket-Intake",
      "x-github-api-version": "2022-11-28", ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    signal: AbortSignal.timeout(10_000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const value = response.ok ? await readBoundedJsonResponse(response, JSON_LIMIT, 5_000).catch(() => undefined) : undefined
  if (!response.ok) await response.body?.cancel().catch(() => {})
  return { ok: response.ok, status: response.status, value }
}

async function graphql(token: string, query: string, variables: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  const result = await githubJSON("POST", `${GITHUB_API}/graphql`, token, { query, variables })
  return (result.value as { data?: Record<string, unknown> } | undefined)?.data
}

/** One tree read bounds every cited path; line counts are fetched per section. */
async function readTree(repository: string, ref: string, token: string): Promise<{ paths: Set<string>; truncated: boolean } | undefined> {
  const result = await githubJSON("GET", `${GITHUB_API}/repos/${repoPath(repository)}/git/trees/${ref}?recursive=1`, token)
  const body = result.value as { tree?: Array<{ path?: string }>; truncated?: boolean } | undefined
  if (!result.ok || !Array.isArray(body?.tree)) return
  return { paths: new Set(body.tree.flatMap(entry => typeof entry.path === "string" ? [entry.path] : [])), truncated: body.truncated === true }
}

async function readLineCount(repository: string, ref: string, path: string, token: string): Promise<number | undefined> {
  const result = await githubJSON("GET", `${GITHUB_API}/repos/${repoPath(repository)}/contents/${path}?ref=${ref}`, token)
  const body = result.value as { content?: string; encoding?: string } | undefined
  if (!result.ok || body?.encoding !== "base64" || typeof body.content !== "string") return
  return atob(body.content.replace(/\s+/g, "")).split("\n").length
}

type PriorityIDs = { issueID: string; fieldID: string; optionID: string }

function issueIDFrom(data: Record<string, unknown> | undefined): string | undefined {
  const id = (((data?.repository as Record<string, unknown> | undefined)?.issue as Record<string, unknown> | undefined)?.id)
  return typeof id === "string" ? id : undefined
}

function priorityOption(data: Record<string, unknown> | undefined, priority: string): { fieldID: string; optionID: string } | undefined {
  const nodes = ((data?.organization as Record<string, unknown> | undefined)?.issueFields as Record<string, unknown> | undefined)?.nodes
  if (!Array.isArray(nodes)) return
  const field = nodes.find(node => String((node as Record<string, unknown>).name ?? "").toLowerCase() === "priority") as Record<string, unknown> | undefined
  if (!Array.isArray(field?.options) || typeof field.id !== "string") return
  const option = field.options.find(candidate => (candidate as Record<string, unknown>).name === priority) as Record<string, unknown> | undefined
  return typeof option?.id === "string" ? { fieldID: field.id, optionID: option.id } : undefined
}

async function priorityIDs(repository: string, issue: number, priority: string, token: string): Promise<PriorityIDs | undefined> {
  const [owner, name] = repoPath(repository).split("/")
  const data = await graphql(token,
    `query ($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { id } } organization(login: $owner) { issueFields(first: 100) { nodes { ... on IssueFieldSingleSelect { id name options { id name } } } } } }`,
    { owner, name, number: issue })
  const issueID = issueIDFrom(data)
  const option = priorityOption(data, priority)
  return issueID && option ? { issueID, ...option } : undefined
}

async function storedPriority(repository: string, issue: number, token: string): Promise<string | undefined> {
  const [owner, name] = repoPath(repository).split("/")
  const data = await graphql(token,
    `query ($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } } } }`,
    { owner, name, number: issue })
  const values = (((data?.repository as Record<string, unknown> | undefined)?.issue as Record<string, unknown> | undefined)?.issueFieldValues as Record<string, unknown> | undefined)?.nodes
  if (!Array.isArray(values)) return
  const node = values.find(candidate => String(((candidate as Record<string, unknown>).field as Record<string, unknown> | undefined)?.name ?? "").toLowerCase() === "priority") as Record<string, unknown> | undefined
  return typeof node?.name === "string" ? node.name : undefined
}

async function writePriority(repository: string, issue: number, triage: Triage, token: string): Promise<PriorityOutcome> {
  if (!triage.priority) return "unset"
  const ids = await priorityIDs(repository, issue, triage.priority, token)
  if (!ids) {
    logEvent("agent.triage.priority.unavailable", { repository, issue })
    return "failed"
  }
  const suggest = shouldSuggest(triage)
  await graphql(token, PRIORITY_QUERY, priorityVariables({ ...ids, triage, suggest }))
  if (suggest) return "suggested"
  return await storedPriority(repository, issue, token) === triage.priority ? "set" : "failed"
}

async function upsertComment(repository: string, issue: number, body: string, token: string): Promise<string | undefined> {
  const viewer = await githubJSON("GET", `${GITHUB_API}/user`, token)
  const login = (viewer.value as { login?: unknown } | undefined)?.login
  if (typeof login !== "string") return
  const base = `${GITHUB_API}/repos/${repoPath(repository)}/issues/${issue}/comments`
  const listed = await githubJSON("GET", `${base}?per_page=100`, token)
  const comments = Array.isArray(listed.value) ? listed.value as Array<Record<string, unknown>> : []
  const prior = comments.find(comment => (comment.user as Record<string, unknown> | undefined)?.login === login &&
    typeof comment.body === "string" && comment.body.includes("<!-- issue-triage:v1 -->"))
  const result = prior && typeof prior.id === "number"
    ? await githubJSON("PATCH", `${GITHUB_API}/repos/${repoPath(repository)}/issues/comments/${prior.id}`, token, { body })
    : await githubJSON("POST", base, token, { body })
  const url = (result.value as { html_url?: unknown } | undefined)?.html_url
  return typeof url === "string" ? url : undefined
}

async function verifiedSections(triage: Triage, repository: string, ref: string, token: string) {
  const tree = await readTree(repository, ref, token)
  if (!tree) return
  const counts = new Map<string, number | undefined>()
  const first = verifySections(triage, { exists: path => tree.paths.has(path), lineCount: path => counts.get(path) })
  if (!tree.truncated) {
    const measured = await Promise.all(first.triage.codeSections
      .filter(section => section.lines)
      .map(async section => [section.path, await readLineCount(repository, ref, section.path, token)] as const))
    for (const [path, total] of measured) counts.set(path, total)
  }
  const second = verifySections(first.triage, { exists: path => tree.paths.has(path), lineCount: path => counts.get(path) })
  return { ...second, dropped: [...first.dropped, ...second.dropped], truncated: tree.truncated }
}

function triageNotice(input: { repository: string; issue: number; priority: string | null; commentURL: string; body: string }): string {
  const head = `*Triage #${input.issue} — ${input.priority ?? "unset"}*`
  return codeChatText(`${head}\n<${input.repository}/issues/${input.issue}|Issue #${input.issue}> · <${input.commentURL}|Comment>\n\n${input.body}`)
}

async function publishTriage(request: Request, ports: AgentToolPorts): Promise<Response> {
  const input = readTriageRequest(await request.json().catch(() => undefined))
  if (typeof input === "string") return reply({ error: input }, 400)
  const binding = await ports.binding()
  if (!binding || binding.repository !== input.repository) return reply({ error: "repository is not bound to this conversation" }, 409)
  const token = await ports.token(binding.repository)
  if (!token) return reply({ error: "GitHub credential is unavailable" }, 503)
  const ref = input.ref ?? binding.baseCommit
  if (!ref) return reply({ error: "the workspace has no base commit" }, 409)
  const verified = await verifiedSections(input.triage, binding.repository, ref, token)
  if (!verified) return reply({ error: "the cited commit is unavailable" }, 502)

  const priority = await writePriority(binding.repository, input.issue, verified.triage, token)
  const body = renderTriageComment(verified.triage, { repository: binding.repository, ref, priorityOutcome: priority })
  const url = await upsertComment(binding.repository, input.issue, body, token)
  if (!url) return reply({ error: "GitHub did not accept the comment" }, 502)
  await ports.notify(triageNotice({ repository: binding.repository, issue: input.issue, priority: verified.triage.priority, commentURL: url, body }))
  logEvent("agent.triage.published", { repository: binding.repository, issue: input.issue, priority, dropped: verified.dropped.length })
  return reply({
    published: true, comment: url, priority, dropped: verified.dropped.map(section => section.path),
    ...(verified.truncated ? { lineRanges: "not verified: the tree response was truncated" } : {}),
  })
}
