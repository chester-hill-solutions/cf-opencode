import { z } from "zod"
import { McpServer } from "@modelcontextprotocol/server"
import type { Env } from "./env"
import { authenticateApiKeyBearer, type AuthActor } from "./auth-session"
import type { ApiKeyCapability, ApiKeyPrincipal } from "./api-keys"
import { authorizeConversationKey, mcpToolCapability } from "./api-key-scope"
import { callerContextHeaders } from "./caller-context"
import { conversationStub, KEY_PATTERN } from "./worker-routes"
import { mcpBackend as backend } from "./blood/api-mcp"
import type { McpCall } from "./blood/api-mcp"
import { githubReviewPreviewInput, githubReviewPreviewOutput } from "./github-review-preview-contract"
import { workTurnURL } from "./work-turn-link"
import { WORK_ORDER_DETAIL_LIMIT } from "./work-order"
import { delegationEnvelopeSchema, parseDelegationSubmission } from "./delegation"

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
const answerKey = z.string().regex(/^[A-Za-z0-9:_-]{1,128}$/).describe("Optional client token making one answer retry distinguishable")

const DELEGATION_HANDLE = z.object({
  schemaVersion: z.literal(1),
  conversation: z.string(),
  turnID: z.string(),
  state: z.string(),
  workspace: z.object({
    requestedClass: z.enum(["disposable", "kept", "existing"]),
    status: z.enum(["not_provisioned", "selected", "bound"]),
    reference: z.string().nullable(),
  }),
  lifecycle: z.object({ progress: z.string(), terminal: z.boolean() }),
  blocker: z.string().nullable(),
  attention: z.enum(["approval", "settlement", "outcome_unknown", "quota"]).nullable(),
  retention: z.object({
    basis: z.literal("existing_turn_retention"),
    turnCount: z.number().int().positive(),
    turnWindowMs: z.number().int().positive(),
    keyWindowMs: z.number().int().positive(),
    expiresAt: z.string(),
    keyWindowExpiresAt: z.string(),
    permanent: z.literal(false),
  }),
  delegation: z.object({
    schemaVersion: z.literal(1),
    delegationID: z.string(),
    issuedAt: z.string(),
    policyRevision: z.object({ schemaVersion: z.literal(1), id: z.string() }),
  }),
  nextAction: z.object({
    action: z.enum(["status", "questions", "read"]),
    mcpTool: z.enum(["status", "questions", "read"]),
    path: z.string(),
  }),
})
const DELEGATION_SUMMARY = z.object({
  schemaVersion: z.literal(1),
  delegationID: z.string(),
  version: z.literal(1),
  issuedAt: z.string(),
  policyRevision: z.object({ schemaVersion: z.literal(1), id: z.string() }),
  authority: z.object({
    actorKind: z.literal("api_key"),
    directorClaim: z.literal("not_claimed"),
    delegationChain: z.literal("unsupported_pending_G1_805"),
  }),
})
const TURN_ENVELOPE = z.object({
  turn: z.object({ id: z.string(), state: z.string() }).passthrough(),
  handle: DELEGATION_HANDLE.optional(),
  delegation: DELEGATION_SUMMARY.optional(),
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
const CONTINUATION = z.object({
  ok: z.boolean(),
  continuation: z.object({
    turnID: z.string(),
    attempt: z.number().int(),
    nextAttemptAt: z.number().int(),
  }).passthrough().optional(),
  error: z.string().optional(),
}).passthrough()
const QUESTION_LIST = z.object({
  questions: z.array(z.object({ id: z.string(), kind: z.enum(["permission", "question"]) }).passthrough()),
})
const ANSWER_ACK = z.object({
  schemaVersion: z.literal(1),
  receiptID: z.string(),
  requestID: z.string(),
  acceptedAt: z.string(),
  expiresAt: z.string(),
  digest: z.string(),
  disposition: z.enum(["accepted", "replayed"]),
})
const ACK = z.object({
  ok: z.boolean(),
  accepted: z.boolean().optional(),
  replayed: z.boolean().optional(),
  answer: ANSWER_ACK.optional(),
}).passthrough()
const ANSWER = z.object({
  conversation,
  questionID: z.string().min(1),
  turn: turn.optional(),
  decision: z.enum(["once", "always", "reject", "allow_repository_inspection", "use_repository_tools"]).optional(),
  /** Optional denial note; without one the harness supplies a default. */
  message: z.string().max(500).optional(),
  answer: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional(),
  idempotencyKey: answerKey.optional(),
})

class ContractError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`${status} ${code}`)
  }
}

interface McpSession {
  env: Env
  principal: ApiKeyPrincipal
  callerHeaders: Record<string, string>
}
interface ToolCall { tool: string; key: string; plan: McpCall; id?: string; body?: unknown; delivery?: string }

function conversationPath(plan: McpCall, id?: string): string {
  return plan.path + (id === undefined ? "" : encodeURIComponent(id)) + (plan.suffix ?? "")
}

function requireToolScope(session: McpSession, key: string, tool: string, delivery?: string): void {
  const capability: ApiKeyCapability | undefined = mcpToolCapability(tool, delivery)
  if (!capability) throw new ContractError(403, "insufficient_capability")
  const denial = authorizeConversationKey(key, session.principal, capability)
  if (denial) throw new ContractError(denial.status, denial.code)
}

async function call(session: McpSession, input: ToolCall): Promise<unknown> {
  const { tool, key, plan, delivery } = input
  requireToolScope(session, key, tool, delivery)
  const path = conversationPath(plan, input.id)
  const body = plan.body === "empty" ? {} : input.body
  const response = await conversationStub(session.env, key).fetch(`https://conversation${path}`, {
    method: plan.method,
    headers: {
      ...session.callerHeaders,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const payload = await response.json().catch(() => undefined) as { error?: string } | undefined
  const result = backend.mcpResult(response.ok, payload !== undefined, tool === "submit", "timeoutMs" in plan)
  if (result.action === "error") throw new ContractError(response.status, payload?.error ?? result.fallback)
  return result.action === "default" ? result.value : payload
}

function structured(value: unknown) {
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
async function waitForTurn(session: McpSession, input: { key: string; turnID: string; deadline: number; plan: McpCall }): Promise<unknown> {
  const status = await call(session, { tool: "status", key: input.key, plan: input.plan, id: input.turnID }) as { turn?: { state?: string; attention?: unknown } }
  const poll = backend.mcpPoll(status.turn?.state, Boolean(status.turn?.attention), () => Date.now() >= input.deadline)
  if ("timedOut" in poll) return { ...status, timedOut: poll.timedOut }
  await new Promise((resolve) => setTimeout(resolve, poll.delayMs))
  return waitForTurn(session, input)
}

function registerSubmitTool(mcp: McpServer, session: McpSession, requestURL?: string): void {
  mcp.registerTool("submit", {
  title: "Submit a turn",
  description: "Start work in a conversation. Queued work returns a turn for wait or status. Steer and interrupt may return an acknowledgement without a turn.",
  inputSchema: z.object({
    conversation,
    text: z.string().min(1).describe("The request or work order goal"),
    workOrder: workOrder.optional(),
    delegation: delegationEnvelopeSchema.optional().describe("Versioned structured delegation envelope (v1). Requires idempotencyKey and the queue path."),
    user: z.string().min(1).optional(),
    idempotencyKey: z.string().min(1).max(128).optional(),
    delivery: z.enum(["queue", "steer", "interrupt"]).optional(),
    replaceQueue: z.boolean().optional(),
    model: z.string().max(192).optional().describe("Optional provider/model for this queued turn"),
  }),
  outputSchema: SUBMIT_ENVELOPE,
  }, async (input) => {
  requireToolScope(session, input.conversation, "submit", input.delivery)
  const delegation = parseDelegationSubmission({
    text: input.text, delegation: input.delegation, workOrder: input.workOrder, delivery: input.delivery,
    replaceQueue: input.replaceQueue, idempotencyKey: input.idempotencyKey,
  })
  if (delegation.error) throw new ContractError(400, delegation.error)
  return structured(submitReceipt(await call(session, {
    tool: "submit", key: input.conversation, plan: backend.mcpTool("submit"), body: input, delivery: input.delivery,
  }), input, requestURL))
  })
}

function registerQuestions(mcp: McpServer, session: McpSession) {
  mcp.registerTool("questions", {
    title: "Pending questions",
    description: "Permissions and form questions currently blocking the conversation.",
    inputSchema: z.object({ conversation }),
    outputSchema: QUESTION_LIST,
  }, async (input) => structured(await call(session, { tool: "questions", key: input.conversation, plan: backend.mcpTool("questions") })))

  mcp.registerTool("answer", {
    title: "Answer a question",
    description: "Answer one pending permission or form question. The first answer wins. An optional idempotencyKey returns a scoped acknowledgement digest.",
    inputSchema: ANSWER,
    outputSchema: ACK,
  }, async (input) => {
    const plan = backend.mcpAnswer(input.decision, Boolean(input.message))
    const values = { ...input, turnID: input.turn }
    return structured(await call(session, {
      tool: "answer", key: input.conversation, plan, id: input.questionID,
      body: {
        ...Object.fromEntries(plan.fields.map(field => [field, values[field]])),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      },
    }))
  })
}

function server(env: Env, actor: Extract<AuthActor, { kind: "apiKey" }>, requestURL?: string): McpServer {
  const session: McpSession = {
    env,
    principal: actor.principal,
    callerHeaders: callerContextHeaders(actor, "mcp"),
  }
  const mcp = new McpServer({ name: "cf-opencode", version: "1.0.0" })

  mcp.registerTool("preview_github_review", {
    title: "Preview GitHub review conditions",
    description: "Check a pull request in the repository selected in Work against the proposed reviewer, target branch, and labels. Returns its exact head and the match reason.",
    annotations: { readOnlyHint: true },
    inputSchema: githubReviewPreviewInput.extend({ conversation: conversation.regex(KEY_PATTERN) }),
    outputSchema: githubReviewPreviewOutput,
  }, async ({ conversation: key, ...input }) => structured(await call(session, { tool: "preview_github_review", key, plan: backend.mcpTool("preview_github_review"), body: input })))

  registerSubmitTool(mcp, session, requestURL)

  mcp.registerTool("status", {
    title: "Turn status",
    description: "Lifecycle, accounting state, cancellation and output availability for one turn.",
    inputSchema: z.object({ conversation, turn }),
    outputSchema: TURN_ENVELOPE,
  }, async (input) => structured(await call(session, { tool: "status", key: input.conversation, plan: backend.mcpTool("status"), id: input.turn })))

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
    return structured(await waitForTurn(session, {
      key: input.conversation, turnID: input.turn, deadline: now + plan.timeoutMs, plan,
    }))
  })

  mcp.registerTool("read", {
    title: "Read the reply",
    description: "Assistant output produced by one turn, when the conversation still retains it.",
    inputSchema: z.object({ conversation, turn }),
    outputSchema: REPLY,
  }, async (input) => structured(await call(session, { tool: "read", key: input.conversation, plan: backend.mcpTool("read"), id: input.turn })))

  mcp.registerTool("cancel", {
    title: "Cancel a turn",
    description: "Cancel exactly one turn. Reports requested, queuedCleared, observedStop and settled independently.",
    inputSchema: z.object({ conversation, turn }),
    outputSchema: CANCELLATION,
  }, async (input) => structured(await call(session, { tool: "cancel", key: input.conversation, plan: backend.mcpTool("cancel"), id: input.turn })))

  mcp.registerTool("continue", {
    title: "Continue a turn",
    description: "Re-arm one exhausted automatic retry on the same turn while its reservation is still held. An idempotency key is required; replaying it returns the same receipt.",
    inputSchema: z.object({ conversation, turn, idempotencyKey: answerKey }),
    outputSchema: CONTINUATION,
  }, async (input) => structured(await call(session, {
    tool: "continue", key: input.conversation, plan: { method: "POST", path: "/turns/", suffix: "/continue", body: "input" }, id: input.turn,
    body: { idempotencyKey: input.idempotencyKey },
  })))

  registerQuestions(mcp, session)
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
  const actor = auth.actor
  const { createMcpHandler } = await mcpModuleFor()
  const handler = createMcpHandler(
    ({ requestInfo }) => server(env, actor, requestInfo?.url),
    { route: "/mcp" },
  )
  return handler(request, env, ctx)
}
