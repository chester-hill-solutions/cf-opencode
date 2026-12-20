import { Plugin } from "@opencode/plugin"
import { Schema } from "effect"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { readBoundedJsonResponse } from "../../../src/http-json.ts"
import { KEY_PATTERN } from "../../../src/conversation-key.ts"
import { PUBLICATION_COMMIT } from "../../../src/workspace-publication-contract.ts"
import { workspaceStatusTool } from "./workspace-status.ts"
import { buildCredentialForm, type CredentialNamespace } from "./credential-request.ts"
import { credentialUseRequest, credentialUseSpec, type CredentialUseInput } from "./credential-use-spec.ts"
import {
  CREDENTIAL_CONSENT_DISCOVER_STATES,
  GITHUB_REPOSITORY_INSPECTION_OPERATION,
  GITHUB_REPOSITORY_INSPECTION_REFERENCE,
  GITHUB_REPOSITORY_PATTERN,
  GITHUB_SETUP_PATH,
  credentialConsentRequest,
  credentialConsentSpec,
  type CredentialConsentDiscoverState,
  type CredentialConsentInput,
} from "./credential-consent-spec.ts"

const TRIAGE_FILE = ".issue-triage/triage.json"
const ISSUE_FILE = ".issue-triage/issue.json"
const SHORT = 8 * 1024

type Reply = { status: number; body: unknown }
type Target = { origin: string; token: string; conversation: string }

function credentialNamespace(value: string | undefined): CredentialNamespace | undefined {
  if (value === undefined) return undefined
  if (value === "provider" || value === "connection" || value === "credential") return value
  throw new Error("Credential namespace must be provider, connection or credential.")
}

interface PostOptions {
  timeout: number
  limit?: number
}

async function post(target: Target, path: string, body: unknown, options: PostOptions): Promise<Reply> {
  const response = await fetch(`${target.origin}/api/agent/${path}`, {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${target.token}`,
      "content-type": "application/json",
      "x-aboiteau-conversation": target.conversation,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(options.timeout),
  })
  const value = await readBoundedJsonResponse(response, options.limit ?? SHORT, 5_000).catch(() => undefined)
  return { status: response.status, body: value }
}

function triageMessage(reply: Reply): string {
  const body = reply.body as { comment?: unknown; priority?: unknown; dropped?: unknown; error?: unknown } | undefined
  if (reply.status === 200 && typeof body?.comment === "string") {
    const dropped = Array.isArray(body.dropped) && body.dropped.length
      ? ` Dropped ${body.dropped.length} cited path(s) that are not in the checkout.`
      : ""
    return `Published triage at ${body.comment}. Priority: ${String(body.priority ?? "unset")}.${dropped}`
  }
  return triageFailure(reply, body)
}

function triageFailure(reply: Reply, body: { error?: unknown } | undefined): string {
  if (reply.status === 401) return "The triage publisher refused the container capability. Tell the operator."
  if (reply.status === 409) return `The workspace is not bound to this repository. ${String(body?.error ?? "")}`.trim()
  return `The triage publisher failed (${reply.status}). ${String(body?.error ?? "No detail.")}`
}

async function triageAction(target: Target, root: string): Promise<string> {
  let triage: unknown
  let issue: unknown
  try {
    triage = JSON.parse(await readFile(join(root, TRIAGE_FILE), "utf8"))
    issue = JSON.parse(await readFile(join(root, ISSUE_FILE), "utf8"))
  } catch { return `Write ${ISSUE_FILE} and ${TRIAGE_FILE} first.` }
  const record = issue as { number?: unknown; repository?: unknown } | undefined
  if (typeof record?.number !== "number" || typeof record.repository !== "string") return `${ISSUE_FILE} must hold a number and a repository URL.`
  const reply = await post(target, "triage", { repository: record.repository, issue: record.number, triage }, { timeout: 60_000 })
    .catch(() => ({ status: 0, body: undefined }))
  return triageMessage(reply)
}

async function codeChatAction(target: Target, text: string): Promise<string> {
  const reply = await post(target, "code-chat", { text }, { timeout: 15_000 }).catch(() => ({ status: 0, body: undefined }))
  if (reply.status === 200) return "Posted to code chat."
  return `Code-chat delivery failed (${reply.status}). ${String((reply.body as { error?: unknown } | undefined)?.error ?? "")}`.trim()
}

async function commitAction(target: Target, input: { message: string; paths: readonly string[] }): Promise<string> {
  if (input.paths.length === 0 || input.paths.length > 50) return "List between 1 and 50 changed files."
  const reply = await post(target, "commit", { message: input.message, paths: input.paths }, { timeout: 45_000 })
    .catch(() => ({ status: 0, body: undefined }))
  const body = reply.body as { committed?: unknown; commit?: unknown; tree?: unknown; error?: unknown; detail?: unknown } | undefined
  if (reply.status === 200 && body?.committed === true) return reviewHandoff(target, body)
  return `Commit failed (${reply.status}). ${String(body?.detail ?? body?.error ?? "No detail.")}`
}

function reviewHandoff(target: Target, result: { commit?: unknown; tree?: unknown }): string {
  const { commit, tree } = result
  if (typeof commit !== "string" || typeof tree !== "string" || !PUBLICATION_COMMIT.test(commit) || !PUBLICATION_COMMIT.test(tree)) {
    return "The commit was recorded locally. Open Review in Work to verify the commit and tree before handing it off."
  }
  const href = workConversationLink(target)
  const review = href ? "Open Review in Work at " + href + "." : "Open Review in Work."
  return "Committed locally at " + commit + " (tree " + tree + "). " + review +
    " After this turn ends, ask the authorized reviewer to verify this commit and tree and approve publication there."
}

function workConversationLink({ origin, conversation }: Target): string | undefined {
  if (!KEY_PATTERN.test(conversation) || conversation === "." || conversation === "..") return
  const url = URL.parse(origin)
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return
  return new URL("/workspace/?" + new URLSearchParams({ conversation }), url.origin).href
}

const CREDENTIAL_LIMIT = 300 * 1024

function credentialReply(reply: Reply): string {
  const body = reply.body as { status?: unknown; contentType?: unknown; body?: unknown; error?: unknown } | undefined
  if (reply.status === 200 && typeof body?.status === "number" && typeof body.body === "string") {
    const type = typeof body.contentType === "string" ? ` (${body.contentType})` : ""
    return `HTTP ${body.status}${type}\n${body.body}`
  }
  return `Credential use failed (${reply.status}). ${String(body?.error ?? "No detail.")}`
}

async function useCredentialAction(target: Target, input: CredentialUseInput): Promise<string> {
  const reply = await post(target, "credential-use", credentialUseRequest(input), {
    timeout: 45_000,
    limit: CREDENTIAL_LIMIT,
  }).catch(() => ({ status: 0, body: undefined }))
  return credentialReply(reply)
}

interface CredentialToolInput {
  target: string
  displayName?: string
  namespace?: string
  instructions?: string
  fields: ReadonlyArray<{
    key: string
    label: string
    secret?: boolean
    required?: boolean
    placeholder?: string
    description?: string
  }>
}

function credentialRequestTool() {
  return {
        name: "request_credential",
        description: "Describe a credential the user should enter in Work. Returns the title, description and fields for the form tool. Secret fields are stored in the vault and returned as vault:<key>; never ask for the value in chat. Known provider fields for use_credential: resend apiKey; cloudflare apiToken + accountId; github token. Use namespace provider and the provider id.",
        options: { codemode: false },
        input: Schema.Struct({
          target: Schema.String.check(Schema.isMaxLength(64)),
          displayName: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
          namespace: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(32))),
          instructions: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1_000))),
          fields: Schema.Array(Schema.Struct({
            key: Schema.String.check(Schema.isMaxLength(64)),
            label: Schema.String.check(Schema.isMaxLength(100)),
            secret: Schema.optionalKey(Schema.Boolean),
            required: Schema.optionalKey(Schema.Boolean),
            placeholder: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))),
            description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
          })),
        }),
        output: Schema.Struct({
          title: Schema.String,
          description: Schema.String,
          fields: Schema.Array(Schema.Struct({
            key: Schema.String,
            title: Schema.String,
            type: Schema.String,
            required: Schema.Boolean,
            description: Schema.optionalKey(Schema.String),
            placeholder: Schema.optionalKey(Schema.String),
          })),
          vaultKeys: Schema.Array(Schema.String),
          message: Schema.String,
        }),
    execute: async (input: CredentialToolInput) => {
          const namespace = credentialNamespace(input.namespace)
          const spec = buildCredentialForm({
            target: input.target,
            ...(input.displayName ? { displayName: input.displayName } : {}),
            ...(namespace ? { namespace } : {}),
            ...(input.instructions ? { instructions: input.instructions } : {}),
            fields: input.fields,
          })
          return { output: spec, content: `${spec.message}\n\n${JSON.stringify(spec.fields, null, 2)}` }
        },
      }
}

function credentialUseTool(target: Target) {
  return credentialUseSpec((input) => useCredentialAction(target, input))
}

const CONSENT_TIMEOUT = 45_000
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/
const SAFE_RESOURCE = /^[A-Za-z0-9._/-]{1,140}$/

function safeField(value: unknown, pattern: RegExp): string | undefined {
  if (typeof value !== "string") return undefined
  return pattern.test(value) ? value : undefined
}

function field(value: unknown, pattern: RegExp, fallback: string): string {
  return safeField(value, pattern) ?? fallback
}

function leaseText(value: unknown): string {
  if (value === null || value === undefined) return "none"
  return safeField(value, SAFE_ID) ?? "unknown"
}

function expiryText(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  return Math.abs(value) <= 8.64e15 ? new Date(value).toISOString() : undefined
}

function nextStep(state: string, outcome: string): string {
  if (outcome === "approved") return " The owner approved one inspection; call this tool with action use and this requestId."
  if (outcome === "succeeded") return " The single-use inspection already completed."
  if (outcome === "uncertain") return " The admitted inspection outcome is uncertain; do not retry it."
  if (state === "pending") return " The workspace owner must Allow once in Settings > GitHub; do not ask for approval in chat."
  return ""
}

function consentStatusMessage(body: Record<string, unknown>): string {
  const requestId = field(body.requestId, SAFE_ID, "unknown")
  const state = field(body.state, SAFE_ID, "unknown")
  const outcome = field(body.outcome, SAFE_ID, state)
  const lease = leaseText(body.leaseState)
  const resource = safeField(body.resource, SAFE_RESOURCE)
  const receipt = safeField(body.receiptId, SAFE_ID)
  const reason = safeField(body.reason, SAFE_ID)
  const expires = expiryText(body.expiresAt)
  let message = `GitHub repository inspection request ${requestId}${resource ? " for " + resource : ""}: state ${state}, outcome ${outcome}, lease ${lease}${expires ? ", expires " + expires : ""}.`
  if (receipt) message += ` Receipt ${receipt}.`
  if (reason) message += ` Reason ${reason}.`
  return message + nextStep(state, outcome)
}

function consentResultMessage(body: Record<string, unknown>): string {
  const receipt = safeField(body.receiptId, SAFE_ID)
  if (body.accessible === true) {
    return `GitHub repository inspection succeeded${receipt ? " (receipt " + receipt + ")" : ""}. The connected credential stayed in the host.`
  }
  const reason = field(body.reason, SAFE_ID, "reported")
  return `GitHub repository inspection was refused by the provider (reason ${reason}${receipt ? ", receipt " + receipt : ""}).`
}

function setupGuidance(code: string | undefined): string | undefined {
  if (code === "github_setup_required") {
    return `GitHub setup is required. Ask the workspace owner to connect GitHub in Settings > GitHub (${GITHUB_SETUP_PATH}); never ask for tokens or secrets in chat. Then call action discover again.`
  }
  if (code === "stale") return "The GitHub connection or approval changed. Call action discover again before requesting or using an inspection."
  if (code === "resource_mismatch") {
    return `The requested repository does not match the saved GitHub connection. Call action discover to read the connected repository, or ask the workspace owner to check Settings > GitHub (${GITHUB_SETUP_PATH}).`
  }
  return undefined
}

function consentError(reply: Reply, body: Record<string, unknown> | undefined): string {
  if (reply.status === 401) return "The host refused the container capability. Tell the operator."
  const code = safeField(body?.code, SAFE_ID)
  const guidance = setupGuidance(code)
  const label = `GitHub repository inspection failed (${reply.status})${code ? " [" + code + "]" : ""}.`
  return guidance ? `${label} ${guidance}` : label
}

function replyBody(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  return raw as Record<string, unknown>
}

function consentSuccessReply(reply: Reply, body: Record<string, unknown> | undefined): string | undefined {
  if (reply.status !== 200 || !body) return undefined
  if (typeof body.accessible === "boolean") return consentResultMessage(body)
  if (typeof body.requestId === "string") return consentStatusMessage(body)
  return undefined
}

function consentUncertainReply(reply: Reply, body: Record<string, unknown> | undefined): string | undefined {
  if (reply.status !== 202) return undefined
  const receipt = safeField(body?.receiptId, SAFE_ID)
  return `GitHub repository inspection outcome is uncertain${receipt ? " (receipt " + receipt + ")" : ""}. Do not retry the inspection; check status or reconcile with the owner.`
}

function consentReply(reply: Reply): string {
  const body = replyBody(reply.body)
  return consentSuccessReply(reply, body) ?? consentUncertainReply(reply, body) ?? consentError(reply, body)
}

function discoverState(value: unknown): CredentialConsentDiscoverState | undefined {
  for (const state of CREDENTIAL_CONSENT_DISCOVER_STATES) if (value === state) return state
  return undefined
}

function discoverResource(value: unknown): string | null | undefined {
  if (value === null) return null
  const resource = safeField(value, GITHUB_REPOSITORY_PATTERN)
  if (!resource) return undefined
  const name = resource.split("/")[1]
  return name === "." || name === ".." ? undefined : resource
}

function discoverStatus(body: Record<string, unknown> | undefined): { state: CredentialConsentDiscoverState; resource: string | null } | undefined {
  if (!body) return undefined
  if (body.ref !== GITHUB_REPOSITORY_INSPECTION_REFERENCE) return undefined
  if (body.provider !== "github") return undefined
  if (body.operation !== GITHUB_REPOSITORY_INSPECTION_OPERATION) return undefined
  if (body.setupPath !== GITHUB_SETUP_PATH) return undefined
  const state = discoverState(body.state)
  const resource = discoverResource(body.resource)
  if (!state || resource === undefined || (state === "missing") !== (resource === null)) return undefined
  return { state, resource }
}

function discoverStatusMessage(status: { state: CredentialConsentDiscoverState; resource: string | null }): string {
  const suffix = status.resource ? ` for ${status.resource}` : ""
  if (status.state === "missing") {
    return `GitHub repository inspection status: missing. No connected GitHub repository is saved for this workspace. The workspace owner must open Settings > GitHub (${GITHUB_SETUP_PATH}) and connect the repository. Never ask for tokens or secrets in chat. After setup, call action discover again.`
  }
  if (status.state === "expired") {
    return `GitHub repository inspection status: expired${suffix}. Ask the workspace owner to reconnect GitHub in Settings > GitHub (${GITHUB_SETUP_PATH}); never ask for tokens or secrets in chat. Then call action discover again.`
  }
  return `GitHub repository inspection status: approval_required${suffix}. Only if this matches the requested repository, call action request with repository ${status.resource}. Direct the owner to Settings > GitHub (${GITHUB_SETUP_PATH}) to review and Allow once. Never ask for approval or secrets in chat. Check status before use.`
}

function discoverReply(reply: Reply): string {
  if (!reply.status) return "GitHub repository inspection discovery failed: the host did not answer. Try again before requesting approval."
  if (reply.status !== 200) return consentError(reply, replyBody(reply.body))
  const status = discoverStatus(replyBody(reply.body))
  return status ? discoverStatusMessage(status) : "GitHub repository inspection discovery failed: the host returned an unrecognized status."
}

async function credentialConsentAction(target: Target, input: CredentialConsentInput): Promise<string> {
  const reply = await post(target, "credential-consent", credentialConsentRequest(input), {
    timeout: CONSENT_TIMEOUT,
    limit: SHORT,
  }).catch(() => ({ status: 0, body: undefined }))
  if (!reply.status && input.action === "use") return "Inspection outcome unknown. Check status before taking any further action. Do not retry."
  if (input.action === "discover") return discoverReply(reply)
  return consentReply(reply)
}

export default Plugin.define({
  id: "aboiteau-agent-capabilities",
  async setup(ctx) {
    const { ABOITEAU_WORKSPACE_STATUS_ORIGIN: workspaceOrigin, ABOITEAU_WORKSPACE_STATUS_CONVERSATION: workspaceConversation,
      ABOITEAU_WORKSPACE_STATUS_TOKEN: workspaceToken } = process.env
    if (workspaceOrigin && workspaceConversation && workspaceToken) {
      const workspaceTarget = { origin: workspaceOrigin, conversation: workspaceConversation, token: workspaceToken }
      await ctx.tool.transform(tools => tools.add(workspaceStatusTool(body => post(workspaceTarget, "workspace-status", body, { timeout: 25_000, limit: 128 * 1024 }))))
    }
    const { ABOITEAU_ORIGIN: origin, ABOITEAU_CONVERSATION: conversation, ABOITEAU_TOOL_TOKEN: token } = process.env
    if (!origin || !conversation || !token) return
    const root = ctx.location.directory
    const target: Target = { origin, token, conversation }
    const consentPilot = process.env.ABOITEAU_GITHUB_CONSENT === "1"

    await ctx.tool.transform(tools => {
      tools.add({
        name: "aboiteau_capabilities",
        description: "Confirm that the Aboiteau capability plugin is loaded. Use only when asked to check tool availability.",
        options: { codemode: false },
        input: Schema.Struct({ check: Schema.optionalKey(Schema.String) }),
        output: Schema.Struct({ message: Schema.String }),
        execute: async (_input, _context) => {
          const message = "Aboiteau capability plugin is loaded."
          return { output: { message }, content: message }
        },
      })

      tools.add({
        name: "publish_issue_triage",
        description: "Publish the triage you wrote. Reads .issue-triage/triage.json and .issue-triage/issue.json, then posts or updates the triage comment and the org Priority field. Use it once, after the file is complete.",
        options: { codemode: false },
        input: Schema.Struct({ confirm: Schema.optionalKey(Schema.Boolean) }),
        output: Schema.Struct({ message: Schema.String }),
        execute: async (_input, _context) => {
          const message = await triageAction(target, root)
          return { output: { message }, content: message }
        },
      })

      tools.add({
        name: "post_code_chat",
        description: "Post one short report to the team's code channel (#code-chat). Use it at the end of a sweep with the issues you handled and what is left for a human. Plain text; Slack mrkdwn works.",
        options: { codemode: false },
        input: Schema.Struct({ text: Schema.String.check(Schema.isMaxLength(3_500)) }),
        output: Schema.Struct({ message: Schema.String }),
        execute: async (input, _context) => {
          const message = await codeChatAction(target, input.text)
          return { output: { message }, content: message }
        },
      })

      tools.add({
        name: "commit_workspace",
        description: "Commit only the listed changed files on this conversation's branch and hand the exact commit and tree to an authorized reviewer in Work. One issue per commit. List every changed path and a short message; untracked files count too.",
        options: { codemode: false },
        input: Schema.Struct({
          message: Schema.String.check(Schema.isMaxLength(200)),
          paths: Schema.Array(Schema.String),
        }),
        output: Schema.Struct({ message: Schema.String }),
        execute: async (input, _context) => {
          const message = await commitAction(target, input)
          return { output: { message }, content: message }
        },
      })


      tools.add({
        name: "request_turn_extension",
        description: "As your first tool, ask the owner for 15 or 30 extra minutes. Pending does not extend the deadline or budget.",
        options: { codemode: false },
        input: Schema.Struct({ minutes: Schema.Literals([15, 30]) }),
        output: Schema.Struct({ message: Schema.String }),
        execute: async ({ minutes }, { sessionID, messageID, id }) => {
          const result = await post(target, "turn-extension", { minutes, sessionID, messageID, callID: id },
            { timeout: 10_000 }).catch(() => undefined)
          const message = result?.status === 202 ? "Pending owner approval; deadline unchanged." : "Extension unavailable."
          return { output: { message }, content: message }
        },
      })

      tools.add(credentialRequestTool())


      tools.add(credentialUseTool(target))
      if (consentPilot) tools.add(credentialConsentSpec((input) => credentialConsentAction(target, input)))
    })
  },
})
