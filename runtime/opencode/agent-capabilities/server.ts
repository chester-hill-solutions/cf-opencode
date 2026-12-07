import { Plugin } from "@opencode/plugin"
import { Schema } from "effect"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { readBoundedJsonResponse } from "../../../src/http-json.ts"
import { workspaceStatusTool } from "./workspace-status.ts"

const TRIAGE_FILE = ".issue-triage/triage.json"
const ISSUE_FILE = ".issue-triage/issue.json"
const SHORT = 8 * 1024

type Reply = { status: number; body: unknown }
type Target = { origin: string; token: string; conversation: string }

async function post(target: Target, path: string, body: unknown, timeout: number): Promise<Reply> {
  const response = await fetch(`${target.origin}/api/agent/${path}`, {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${target.token}`,
      "content-type": "application/json",
      "x-aboiteau-conversation": target.conversation,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  })
  const value = await readBoundedJsonResponse(response, path === "workspace-status" ? 128 * 1024 : SHORT, 5_000).catch(() => undefined)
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
  const reply = await post(target, "triage", { repository: record.repository, issue: record.number, triage }, 60_000)
    .catch(() => ({ status: 0, body: undefined }))
  return triageMessage(reply)
}

async function codeChatAction(target: Target, text: string): Promise<string> {
  const reply = await post(target, "code-chat", { text }, 15_000).catch(() => ({ status: 0, body: undefined }))
  if (reply.status === 200) return "Posted to code chat."
  return `Code-chat delivery failed (${reply.status}). ${String((reply.body as { error?: unknown } | undefined)?.error ?? "")}`.trim()
}

async function commitAction(target: Target, input: { message: string; paths: string[] }): Promise<string> {
  if (input.paths.length === 0 || input.paths.length > 50) return "List between 1 and 50 changed files."
  const reply = await post(target, "commit", { message: input.message, paths: input.paths }, 45_000)
    .catch(() => ({ status: 0, body: undefined }))
  const body = reply.body as { commit?: unknown; error?: unknown; detail?: unknown } | undefined
  if (reply.status === 200 && typeof body?.commit === "string") {
    return `Committed ${input.paths.length} file(s) at ${body.commit.slice(0, 12)}. Call publish_workspace next.`
  }
  return `Commit failed (${reply.status}). ${String(body?.detail ?? body?.error ?? "No detail.")}`
}

async function publishAction(target: Target, input: { title?: string; body?: string }): Promise<string> {
  const reply = await post(target, "publish", {
    requestID: crypto.randomUUID(),
    ...(input.title ? { title: input.title } : {}),
    ...(input.body ? { body: input.body } : {}),
  }, 120_000).catch(() => ({ status: 0, body: undefined }))
  return publishMessage(reply)
}

export default Plugin.define({
  id: "aboiteau-agent-capabilities",
  async setup(ctx) {
    const { ABOITEAU_WORKSPACE_STATUS_ORIGIN: workspaceOrigin, ABOITEAU_WORKSPACE_STATUS_CONVERSATION: workspaceConversation,
      ABOITEAU_WORKSPACE_STATUS_TOKEN: workspaceToken } = process.env
    if (workspaceOrigin && workspaceConversation && workspaceToken) {
      const workspaceTarget = { origin: workspaceOrigin, conversation: workspaceConversation, token: workspaceToken }
      await ctx.tool.transform(tools => tools.add(workspaceStatusTool(body => post(workspaceTarget, "workspace-status", body, 25_000))))
    }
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
