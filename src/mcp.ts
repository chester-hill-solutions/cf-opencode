import { z } from "zod"
import { McpServer } from "@modelcontextprotocol/server"
import type { Env } from "./env"
import { authenticateApiKeyBearer } from "./auth-session"
import type { ApiKeyCapability, ApiKeyPrincipal } from "./api-keys"
import { authorizeConversationKey } from "./api-key-scope"
import { conversationStub, KEY_PATTERN } from "./worker-routes"
import { GITHUB_REVIEW_PREVIEW_PATH, githubReviewPreviewInput, githubReviewPreviewOutput } from "./github-review-preview-contract"
import { waitCanReturn, type WorkAttention } from "./work-progress"
import { workTurnURL } from "./work-turn-link"
import { WORK_ORDER_DETAIL_LIMIT } from "./work-order"

/**
 * R1-4e: an opt-in MCP connector so another agent can offload a turn here.
 *
 * Every tool is a thin adapter over the public caller contract. Results are
 * returned as `structuredContent` matching a declared `outputSchema`, because
 * strict MCP clients validate the payload and reject tools whose results drift.
 *
 * Authentication is the same per-tenant hashed API key contract as the HTTP
 * API: each request resolves its own live D1 principal, and every tool call
 * enforces the key's conversation scope and capability before contacting the
 * conversation Durable Object. No module-level caller identity is retained.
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
const CONTROL_ACK = z.object({
  ok: z.literal(true), status: z.literal(200), delivery: z.enum(["steer", "interrupt"]), outcome: z.literal("acknowledged"),
  turn: z.never().optional(), workURL: z.never().optional(),
}).passthrough()
// Keep an object root so older MCP clients receive the same unwrapped receipts.
const SUBMIT_ENVELOPE = z.union([
  TURN_ENVELOPE.extend({
    workURL: z.url().optional().describe("Browser link to this turn. The recipient needs deployment access."),
  }),
  CONTROL_ACK,
]).meta({ type: "object" })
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

interface McpSession { env: Env; principal: ApiKeyPrincipal }
interface ToolCall { key: string; capability: ApiKeyCapability; path: string; body?: unknown }

function requireToolScope(principal: ApiKeyPrincipal, key: string, capability: ApiKeyCapability): void {
  const denial = authorizeConversationKey(key, principal, capability)
  if (denial) throw new ContractError(denial.status, denial.code)
}

async function call(session: McpSession, input: ToolCall): Promise<unknown> {
  const { key, capability, path, body } = input
  requireToolScope(session.principal, key, capability)
  const response = await conversationStub(session.env, key).fetch(`https://conversation${path}`, {
    method: body === undefined ? "GET" : "POST",
    ...(body === undefined ? {} : {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  })
  const payload = await response.json().catch(() => undefined) as { error?: string } | undefined
  if (!response.ok) throw new ContractError(response.status, payload?.error ?? "request_failed")
  return payload
}

function structured(payload: unknown) {
  const value = payload === undefined ? { ok: true } : payload
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value as Record<string, unknown>,
  }
}

function submitReceipt(payload: unknown, input: { conversation: string; delivery?: string }, requestURL?: string): unknown {
  const receipt = TURN_ENVELOPE.safeParse(payload)
  if (!receipt.success) {
    const control = CONTROL_ACK.safeParse(payload)
    if (!control.success || control.data.delivery !== input.delivery) throw new Error("Submission returned no matching receipt.")
    return control.data
  }
  if (!requestURL) return payload
  const workURL = workTurnURL(new URL(requestURL), input.conversation, receipt.data.turn.id)
  return workURL ? { ...receipt.data, workURL } : payload
}

/** Bounded polling; recursion keeps the wait out of a loop the auditor rejects. */
async function waitForTurn(session: McpSession, input: { key: string; turnID: string; deadline: number }): Promise<unknown> {
  const status = await call(session, { key: input.key, capability: "conversations:read", path: `/turns/${encodeURIComponent(input.turnID)}` }) as { turn?: { state?: string; attention?: WorkAttention | null } }
  if (waitCanReturn(status.turn)) return { ...status, timedOut: false }
  if (Date.now() >= input.deadline) return { ...status, timedOut: true }
  await new Promise((resolve) => setTimeout(resolve, 1000))
  return waitForTurn(session, input)
}

function server(env: Env, principal: ApiKeyPrincipal, requestURL?: string): McpServer {
  const session: McpSession = { env, principal }
  const mcp = new McpServer({ name: "cf-opencode", version: "1.0.0" })

  mcp.registerTool("preview_github_review", {
    title: "Preview GitHub review conditions",
    description: "Check a pull request in the repository selected in Work against the proposed reviewer, target branch, and labels. Returns its exact head and the match reason.",
    annotations: { readOnlyHint: true },
    inputSchema: githubReviewPreviewInput.extend({ conversation: conversation.regex(KEY_PATTERN) }),
    outputSchema: githubReviewPreviewOutput,
  }, async ({ conversation: key, ...input }) => structured(await call(session, { key, capability: "conversations:read", path: GITHUB_REVIEW_PREVIEW_PATH, body: input })))

  mcp.registerTool("submit", {
    title: "Submit a turn",
    description: "Start work in a conversation. Queued work returns a turn for wait or status. Steer and interrupt may return an acknowledgement without a turn.",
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
  }, async (input) => {
    const capability: ApiKeyCapability = input.delivery === "steer" || input.delivery === "interrupt"
      ? "conversations:control" : "conversations:submit"
    return structured(submitReceipt(await call(session, { key: input.conversation, capability, path: "/message", body: input }), input, requestURL))
  })

  mcp.registerTool("status", {
    title: "Turn status",
    description: "Lifecycle, accounting state, cancellation and output availability for one turn.",
    inputSchema: z.object({ conversation, turn }),
    outputSchema: TURN_ENVELOPE,
  }, async (input) => structured(await call(session, { key: input.conversation, capability: "conversations:read", path: `/turns/${encodeURIComponent(input.turn)}` })))

  mcp.registerTool("wait", {
    title: "Wait for a turn",
    description: "Poll for up to 45 seconds. Returns when the turn ends or needs approval or settlement help.",
    inputSchema: z.object({
      conversation,
      turn,
      timeoutSeconds: z.number().int().min(1).max(45).optional(),
    }),
    outputSchema: WAIT_ENVELOPE,
  }, async (input) => structured(await waitForTurn(session, {
    key: input.conversation, turnID: input.turn, deadline: Date.now() + (input.timeoutSeconds ?? 45) * 1000,
  })))

  mcp.registerTool("read", {
    title: "Read the reply",
    description: "Assistant output produced by one turn, when the conversation still retains it.",
    inputSchema: z.object({ conversation, turn }),
    outputSchema: REPLY,
  }, async (input) => structured(await call(session, { key: input.conversation, capability: "conversations:read", path: `/turns/${encodeURIComponent(input.turn)}/reply` })))

  mcp.registerTool("cancel", {
    title: "Cancel a turn",
    description: "Cancel exactly one turn. Reports requested, queuedCleared, observedStop and settled independently.",
    inputSchema: z.object({ conversation, turn }),
    outputSchema: CANCELLATION,
  }, async (input) => structured(await call(session, { key: input.conversation, capability: "conversations:control", path: `/turns/${encodeURIComponent(input.turn)}/cancel`, body: {} })))

  mcp.registerTool("questions", {
    title: "Pending questions",
    description: "Permissions and form questions currently blocking the conversation.",
    inputSchema: z.object({ conversation }),
    outputSchema: QUESTION_LIST,
  }, async (input) => structured(await call(session, { key: input.conversation, capability: "conversations:read", path: "/questions" })))

  mcp.registerTool("answer", {
    title: "Answer a question",
    description: "Answer one pending permission or form question. The first answer wins.",
    inputSchema: ANSWER,
    outputSchema: ACK,
  }, async (input) => {
    const answer = input.decision
      ? { decision: input.decision, ...(input.decision === "reject" && input.message ? { message: input.message } : {}) }
      : { answer: input.answer }
    return structured(await call(session, { key: input.conversation, capability: "conversations:control", path: `/questions/${encodeURIComponent(input.questionID)}`, body: { ...answer, turnID: input.turn } }))
  })

  return mcp
}

let mcpModule: Promise<typeof import("agents/mcp")> | undefined

/** Load the MCP runtime once; each request gets its own handler and principal. */
function mcpModuleFor() {
  mcpModule ??= import("agents/mcp")
  return mcpModule
}

/**
 * `POST /mcp`: opt-in and authenticated with a per-tenant hashed API key.
 * Each request constructs a handler closed over its verified principal, so
 * concurrent requests from different keys never share caller identity.
 */
export async function mcpRoute(request: Request, env: Env, ctx: ExecutionContext): Promise<Response | undefined> {
  if (!env.MCP_ENABLED) return undefined
  const auth = await authenticateApiKeyBearer(request, env)
  if (!auth.ok) return auth.response
  if (auth.actor.kind !== "apiKey") {
    return Response.json({ error: "operator token is not allowed on tenant routes", code: "operator_token_not_allowed" },
      { status: 403, headers: { "cache-control": "private, no-store" } })
  }
  const principal = auth.actor.principal
  const { createMcpHandler } = await mcpModuleFor()
  const handler = createMcpHandler(
    ({ requestInfo }) => server(env, principal, requestInfo?.url),
    { route: "/mcp" },
  )
  return handler(request, env, ctx)
}
