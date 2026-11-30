import { Plugin } from "@opencode/plugin"
import { Schema } from "effect"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { readBoundedJsonResponse } from "../../../src/http-json.ts"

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
  const value = await readBoundedJsonResponse(response, SHORT, 5_000).catch(() => undefined)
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

export default Plugin.define({
  id: "aboiteau-agent-capabilities",
  async setup(ctx) {
    const { ABOITEAU_ORIGIN: origin, ABOITEAU_CONVERSATION: conversation, CONTROL_TOKEN: token } = process.env
    if (!origin || !conversation || !token) return
    const root = ctx.location.directory
    const target: Target = { origin, token, conversation }

    await ctx.tool.transform(tools => {
      tools.add({
        name: "publish_issue_triage",
        description: "Publish the triage you wrote. Reads .issue-triage/triage.json and .issue-triage/issue.json, then posts or updates the triage comment and the org Priority field. Use it once, after the file is complete.",
        options: { codemode: false },
        input: Schema.Struct({}),
        output: Schema.Struct({ message: Schema.String }),
        execute: async (_input, _context) => {
          let triage: unknown
          let issue: unknown
          try {
            triage = JSON.parse(await readFile(join(root, TRIAGE_FILE), "utf8"))
            issue = JSON.parse(await readFile(join(root, ISSUE_FILE), "utf8"))
          } catch {
            return { output: { message: `Write ${ISSUE_FILE} and ${TRIAGE_FILE} first.` }, content: "Missing triage files." }
          }
          const record = issue as { number?: unknown; repository?: unknown } | undefined
          if (typeof record?.number !== "number" || typeof record.repository !== "string") {
            return { output: { message: `${ISSUE_FILE} must hold a number and a repository URL.` }, content: "Invalid issue file." }
          }
          const reply = await post(target, "triage", {
            repository: record.repository, issue: record.number, triage,
          }, 60_000).catch(() => ({ status: 0, body: undefined }))
          const message = triageMessage(reply)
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
          const reply = await post(target, "code-chat", { text: input.text }, 15_000).catch(() => ({ status: 0, body: undefined }))
          const message = reply.status === 200 ? "Posted to code chat." : `Code-chat delivery failed (${reply.status}). ${String((reply.body as { error?: unknown } | undefined)?.error ?? "")}`.trim()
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
          const reply = await post(target, "publish", {
            requestID: crypto.randomUUID(),
            ...(input.title ? { title: input.title } : {}),
            ...(input.body ? { body: input.body } : {}),
          }, 120_000).catch(() => ({ status: 0, body: undefined }))
          const message = publishMessage(reply)
          return { output: { message }, content: message }
        },
      })
    })
  },
})
