import { Plugin } from "@opencode/plugin"
import { Schema } from "effect"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { readBoundedJsonResponse } from "../../../src/http-json.ts"
import { buildCredentialForm, type CredentialNamespace } from "./credential-request.ts"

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

function pullRequestOf(body: { publication?: { pullRequest?: { url?: unknown; number?: unknown } } } | undefined) {
  return body?.publication?.pullRequest
}

function publishMessage(reply: Reply): string {
  const body = reply.body as { publication?: { pullRequest?: { url?: unknown; number?: unknown } }; error?: unknown } | undefined
  const pull = pullRequestOf(body)
  if (reply.status === 200 && typeof pull?.url === "string") return `Opened draft pull request #${String(pull.number ?? "?")}: ${pull.url}`
  if (reply.status === 409) return `Publish refused: ${String(body?.error ?? "the workspace cannot publish yet")}`
  return `Publish failed (${reply.status}). ${String(body?.error ?? "No detail.")}`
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

async function commitAction(target: Target, input: { message: string; paths: string[] }): Promise<string> {
  if (input.paths.length === 0 || input.paths.length > 50) return "List between 1 and 50 changed files."
  const reply = await post(target, "commit", { message: input.message, paths: input.paths }, { timeout: 45_000 })
    .catch(() => ({ status: 0, body: undefined }))
  const body = reply.body as { commit?: unknown; error?: unknown; detail?: unknown } | undefined
  if (reply.status === 200 && typeof body?.commit === "string") {
    return `Committed ${input.paths.length} file(s) at ${body.commit.slice(0, 12)}. Call publish_workspace next.`
  }
  return `Commit failed (${reply.status}). ${String(body?.detail ?? body?.error ?? "No detail.")}`
}

const CREDENTIAL_LIMIT = 300 * 1024

interface CredentialUseToolInput {
  provider: string
  method?: string
  path: string
  body?: string
  contentType?: string
}

function credentialPayload(input: CredentialUseToolInput): Record<string, unknown> {
  const headers = input.body !== undefined || input.contentType
    ? { "content-type": input.contentType ?? "application/json" }
    : undefined
  return {
    provider: input.provider,
    ...(input.method ? { method: input.method } : {}),
    path: input.path,
    ...(input.body !== undefined ? { body: input.body } : {}),
    ...(headers ? { headers } : {}),
  }
}

function credentialReply(reply: Reply): string {
  const body = reply.body as { status?: unknown; contentType?: unknown; body?: unknown; error?: unknown } | undefined
  if (reply.status === 200 && typeof body?.status === "number" && typeof body.body === "string") {
    const type = typeof body.contentType === "string" ? ` (${body.contentType})` : ""
    return `HTTP ${body.status}${type}\n${body.body}`
  }
  return `Credential use failed (${reply.status}). ${String(body?.error ?? "No detail.")}`
}

async function useCredentialAction(target: Target, input: CredentialUseToolInput): Promise<string> {
  const reply = await post(target, "credential-use", credentialPayload(input), {
    timeout: 45_000,
    limit: CREDENTIAL_LIMIT,
  }).catch(() => ({ status: 0, body: undefined }))
  return credentialReply(reply)
}

async function publishAction(target: Target, input: { title?: string; body?: string }): Promise<string> {
  const reply = await post(target, "publish", {
    requestID: crypto.randomUUID(),
    ...(input.title ? { title: input.title } : {}),
    ...(input.body ? { body: input.body } : {}),
  }, { timeout: 120_000 }).catch(() => ({ status: 0, body: undefined }))
  return publishMessage(reply)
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
  return {
        name: "use_credential",
        description: "Call a provider API with a stored provider credential. The credential is attached server-side and never shown. Providers: resend, cloudflare, github. Request it first with request_credential using namespace provider and the same provider id; the path must stay on the provider's fixed host. Returns the provider's status and body.",
        options: { codemode: false },
        input: Schema.Struct({
          provider: Schema.String.check(Schema.isMaxLength(64)),
          method: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16))),
          path: Schema.String.check(Schema.isMaxLength(2_048)),
          body: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256 * 1024))),
          contentType: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
        }),
        output: Schema.Struct({ message: Schema.String }),
    execute: async (input: CredentialUseToolInput) => {
          const message = await useCredentialAction(target, input)
          return { output: { message }, content: message }
        },
      }
}

export default Plugin.define({
  id: "aboiteau-agent-capabilities",
  async setup(ctx) {
    const { ABOITEAU_ORIGIN: origin, ABOITEAU_CONVERSATION: conversation, ABOITEAU_TOOL_TOKEN: token } = process.env
    if (!origin || !conversation || !token) return
    const root = ctx.location.directory
    const target: Target = { origin, token, conversation }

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
        description: "Commit only the files you changed, on this conversation's branch, before publish_workspace. One issue per commit. List every changed path and a short message; untracked files count too.",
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


      tools.add(credentialRequestTool())


      tools.add(credentialUseTool(target))

      tools.add({
        name: "publish_workspace",
        description: "Push the conversation's working branch and open a draft pull request. Refuses when the branch has no commits beyond the base or the workspace is busy. Include a body with `Closes #<issue>` when the work resolves one issue.",
        options: { codemode: false },
        input: Schema.Struct({
          title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
          body: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(8_000))),
        }),
        output: Schema.Struct({ message: Schema.String }),
        execute: async (input, _context) => {
          const message = await publishAction(target, input)
          return { output: { message }, content: message }
        },
      })
    })
  },
})
