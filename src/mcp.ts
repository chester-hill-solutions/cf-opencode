import { z } from "zod"
import type { StatelessMcpHandler } from "agents/mcp"
import { McpServer } from "@modelcontextprotocol/server"
import type { Env } from "./env"
import { conversationStub, KEY_PATTERN } from "./worker-routes"
import { backend } from "./blood/backend"
import type { McpCall } from "./blood/api-mcp"
import { githubReviewPreviewInput, githubReviewPreviewOutput } from "./github-review-preview-contract"
import { workTurnURL } from "./work-turn-link"
import { WORK_ORDER_DETAIL_LIMIT } from "./work-order"

/**
 * R1-4e: an opt-in MCP connector so another agent can offload a turn here.
 *
 * Every tool is a thin adapter over the public caller contract. Results are
 * returned as `structuredContent` matching a declared `outputSchema`, because
 * strict MCP clients validate the payload and reject tools whose results drift.
 *
 * Authentication is a shared bearer token for the pilot. Cloudflare's documented
 * remote pattern is OAuth 2.1 (`OAuthResourceServer`) or Cloudflare Access in
 * front of the endpoint; a static token is a stopgap and must not be presented
 * as the final design.
 */

const conversation = z.string().min(1).max(256).describe("Conversation key")
const turn = z.string().min(1).max(128).describe("Turn id from submit")
const workOrder = z.strictObject({
  context: z.string().trim().max(WORK_ORDER_DETAIL_LIMIT).optional().describe("Selected context with its source or provenance"),
  constraints: z.string().trim().max(WORK_ORDER_DETAIL_LIMIT).optional().describe("Constraints for the requested work"),
  acceptanceCriteria: z.string().trim().max(WORK_ORDER_DETAIL_LIMIT).optional().describe("What the requested result should accomplish"),
}).describe("Optional details for a queued request. These fields describe work and provide no permissions.")

const TURN_ENVELOPE = z.object({
  turn: z.object({ id: z.string(), state: z.string() }).passthrough(),
}).passthrough()
const SUBMIT_ENVELOPE = TURN_ENVELOPE.extend({
  workURL: z.url().optional().describe("Browser link to this turn. The recipient needs deployment access."),
})
const WAIT_ENVELOPE = z.object({ timedOut: z.boolean() }).passthrough()
const REPLY = z.object({
  available: z.boolean(),
  reply: z.string(),
  replay: z.enum(["retained", "expired", "none"]),
})
const CANCELLATION = z.object({
  ok: z.boolean(),
  cancellation: z.object({
    requested: z.boolean(),
    queuedCleared: z.boolean(),
    observedStop: z.boolean(),
    settled: z.boolean(),
  }).passthrough(),
}).passthrough()
const QUESTION_LIST = z.object({
  questions: z.array(z.object({ id: z.string(), kind: z.enum(["permission", "question"]) }).passthrough()),
})
const ACK = z.object({ ok: z.boolean() }).passthrough()
const ANSWER = z.object({
  conversation,
  questionID: z.string().min(1),
  turn: turn.optional(),
  decision: z.enum(["once", "always", "reject", "allow_repository_inspection", "use_repository_tools"]).optional(),
  /** Optional denial note; without one the harness supplies a default. */
  message: z.string().max(500).optional(),
  answer: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional(),
})

class ContractError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`${status} ${code}`)
  }
}

function conversationPath(plan: McpCall, id?: string): string {
  return plan.path + (id === undefined ? "" : encodeURIComponent(id)) + (plan.suffix ?? "")
}

async function call(env: Env, key: string, plan: McpCall, { id, input, requestURL }: {
  id?: string; input?: unknown; requestURL?: string
} = {}): Promise<unknown> {
  const path = conversationPath(plan, id)
  const response = await conversationStub(env, key).fetch(`https://conversation${path}`, {
    method: plan.method,
    ...(plan.body === "none" ? {} : {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(plan.body === "empty" ? {} : input),
    }),
  })
  const payload = await response.json().catch(() => undefined) as { error?: string } | undefined
  const result = backend.mcpResult(response.ok, payload !== undefined, Boolean(requestURL), "timeoutMs" in plan)
  if (result.action === "error") throw new ContractError(response.status, payload?.error ?? result.fallback)
  if (result.action === "receipt" && requestURL !== undefined) return submitReceipt(payload, key, requestURL)
  return result.action === "default" ? result.value : payload
}

function structured(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value as Record<string, unknown>,
  }
}

function submitReceipt(payload: unknown, conversation: string, requestURL: string): unknown {
  const receipt = TURN_ENVELOPE.safeParse(payload)
  if (!receipt.success) return payload
  const workURL = workTurnURL(new URL(requestURL), conversation, receipt.data.turn.id)
  return workURL ? { ...receipt.data, workURL } : payload
}

/** Bounded polling; recursion keeps the wait out of a loop the auditor rejects. */
async function waitForTurn(env: Env, key: string, turnID: string, plan: McpCall & { deadline: number }): Promise<unknown> {
  const status = await call(env, key, plan, { id: turnID }) as { turn?: { state?: string; attention?: unknown } }
  const poll = backend.mcpPoll(status.turn?.state, Boolean(status.turn?.attention), () => Date.now() >= plan.deadline)
  if ("timedOut" in poll) return { ...status, timedOut: poll.timedOut }
  await new Promise((resolve) => setTimeout(resolve, poll.delayMs))
  return waitForTurn(env, key, turnID, plan)
}

/** The isolate's bindings, set by the route before the handler runs. */
let bound: Env | undefined

function server(requestURL?: string): McpServer {
  const env = bound
  if (!env) throw new Error("MCP environment is not bound")
  const mcp = new McpServer({ name: "cf-opencode", version: "1.0.0" })

  mcp.registerTool("preview_github_review", {
    title: "Preview GitHub review conditions",
    description: "Check a pull request in the repository selected in Work against the proposed reviewer, target branch, and labels. Returns its exact head and the match reason.",
    annotations: { readOnlyHint: true },
    inputSchema: githubReviewPreviewInput.extend({ conversation: conversation.regex(KEY_PATTERN) }),
    outputSchema: githubReviewPreviewOutput,
  }, async ({ conversation: key, ...input }) => structured(await call(env, key, backend.mcpTool("preview_github_review"), { input })))

  mcp.registerTool("submit", {
    title: "Submit a turn",
    description: "Start work in a conversation. Returns a turn ID and a Work link when available. Use wait or status to follow it.",
    inputSchema: z.object({
      conversation,
      text: z.string().min(1).describe("The request or work order goal"),
      workOrder: workOrder.optional(),
      user: z.string().min(1).optional(),
      idempotencyKey: z.string().min(1).max(128).optional(),
      delivery: z.enum(["queue", "steer", "interrupt"]).optional(),
      replaceQueue: z.boolean().optional(),
      model: z.string().max(192).optional().describe("Optional provider/model for this queued turn"),
    }),
    outputSchema: SUBMIT_ENVELOPE,
  }, async (input) => structured(await call(env, input.conversation, backend.mcpTool("submit"), { input, requestURL })))

  mcp.registerTool("status", {
    title: "Turn status",
    description: "Lifecycle, accounting state, cancellation and output availability for one turn.",
    inputSchema: z.object({ conversation, turn }),
    outputSchema: TURN_ENVELOPE,
  }, async (input) => structured(await call(env, input.conversation, backend.mcpTool("status"), { id: input.turn })))

  mcp.registerTool("wait", {
    title: "Wait for a turn",
    description: "Poll for up to 45 seconds. Returns when the turn ends or needs approval or settlement help.",
    inputSchema: z.object({
      conversation,
      turn,
      timeoutSeconds: z.number().int().min(1).max(45).optional(),
    }),
    outputSchema: WAIT_ENVELOPE,
  }, async (input) => {
    const now = Date.now()
    const plan = backend.mcpWait(input.timeoutSeconds)
    return structured(await waitForTurn(env, input.conversation, input.turn, { ...plan, deadline: now + plan.timeoutMs }))
  })

  mcp.registerTool("read", {
    title: "Read the reply",
    description: "Assistant output produced by one turn, when the conversation still retains it.",
    inputSchema: z.object({ conversation, turn }),
    outputSchema: REPLY,
  }, async (input) => structured(await call(env, input.conversation, backend.mcpTool("read"), { id: input.turn })))

  mcp.registerTool("cancel", {
    title: "Cancel a turn",
    description: "Cancel exactly one turn. Reports requested, queuedCleared, observedStop and settled independently.",
    inputSchema: z.object({ conversation, turn }),
    outputSchema: CANCELLATION,
  }, async (input) => structured(await call(env, input.conversation, backend.mcpTool("cancel"), { id: input.turn })))

  mcp.registerTool("questions", {
    title: "Pending questions",
    description: "Permissions and form questions currently blocking the conversation.",
    inputSchema: z.object({ conversation }),
    outputSchema: QUESTION_LIST,
  }, async (input) => structured(await call(env, input.conversation, backend.mcpTool("questions"))))

  mcp.registerTool("answer", {
    title: "Answer a question",
    description: "Answer one pending permission or form question. The first answer wins.",
    inputSchema: ANSWER,
    outputSchema: ACK,
  }, async (input) => {
    const plan = backend.mcpAnswer(input.decision, Boolean(input.message))
    const values = { ...input, turnID: input.turn }
    const body = Object.fromEntries(plan.fields.map(field => [field, values[field]]))
    return structured(await call(env, input.conversation, plan, { id: input.questionID, input: body }))
  })

  return mcp
}

let handlerFlight: Promise<StatelessMcpHandler> | undefined

/** Built on first use: loading the MCP runtime must not slow every Worker. */
function mcpHandler(route: "/mcp"): Promise<StatelessMcpHandler> {
  handlerFlight ??= import("agents/mcp").then(({ createMcpHandler }) =>
    createMcpHandler(({ requestInfo }) => server(requestInfo?.url), { route }))
  return handlerFlight
}

/** `POST /mcp`: opt-in and bearer-authenticated. Built once per isolate. */
export async function mcpRoute(request: Request, env: Env, ctx: ExecutionContext): Promise<Response | undefined> {
  const gate = backend.mcpGate(Boolean(env.MCP_ENABLED), () => env.MCP_TOKEN, () => env.API_TOKEN,
    token => request.headers.get("authorization") === `Bearer ${token}`)
  if (gate.action === "disabled") return undefined
  if (gate.action === "reply") return Response.json({ error: gate.error }, { status: gate.status })
  // All requests in one isolate share the same bindings, so the factory can read
  // them without the per-request context; the handler itself still receives env.
  bound = env
  return (await mcpHandler(gate.route))(request, env, ctx)
}
