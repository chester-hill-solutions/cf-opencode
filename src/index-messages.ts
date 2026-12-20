import { messageTextError } from "./fetch-router"
import type { Env } from "./env"
import type { MessageRequest } from "./conversation"
import { parseNativeCheckGrant, type NativeCheckGrantRequest } from "./conversation/requests"
import { SLACK_INTAKE_PATH, slackIntakeStub } from "./slack-intake"
import { parseObjectJson } from "./http-json"
import { parseMessageWorkOrder } from "./work-order"
import { parseDelegationSubmission } from "./delegation"

export function publicNativeCheckGrant(value: unknown): { valid: true; grant?: NativeCheckGrantRequest } | { valid: false } {
  if (value === undefined) return { valid: true }
  const grant = parseNativeCheckGrant(value)
  return grant ? { valid: true, grant } : { valid: false }
}

export function slackIntakeRoute(request: Request, env: Env, key: string): Promise<Response> {
  if (request.method !== "GET") return Promise.resolve(new Response("method not allowed", { status: 405, headers: { allow: "GET" } }))
  return slackIntakeStub(env, key).fetch(`https://settings${SLACK_INTAKE_PATH}?key=${encodeURIComponent(key)}`)
}

function browserGrantDenied(browser: boolean, body: Record<string, unknown>): boolean {
  return browser && body.nativeCheckGrant !== undefined
}

export async function messageRoute(
  request: Request,
  conversation: { fetch(input: string, init?: RequestInit): Promise<Response> },
  recordConversation: (() => void) | undefined,
  { replayOnly = false, browser = false, creator, callerHeaders, consentHeaders }: {
    replayOnly?: boolean; browser?: boolean; creator?: () => string | undefined
    callerHeaders?: Record<string, string>; consentHeaders?: Record<string, string>
  } = {},
): Promise<Response> {
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
  const body = parsed.value
  if (browserGrantDenied(browser, body)) return Response.json({ error: "operator authorization required" }, { status: 403 })
  const nativeCheckGrant = publicNativeCheckGrant(body.nativeCheckGrant)
  const error = messageError(body, nativeCheckGrant)
  if (error) return Response.json({ error }, { status: 400 })
  if (!replayOnly) recordConversation?.()
  const message = messageFromBody(body, nativeCheckGrant)
  bindCreator(message, { browser, replayOnly, creator })
  const res = await conversation.fetch(`https://conversation/message${replayOnly ? "/replay" : ""}`, messageInit(message, callerHeaders, consentHeaders))
  return new Response(res.body, { status: res.status, headers: res.headers })
}

function messageInit(
  message: MessageRequest,
  callerHeaders?: Record<string, string>,
  consentHeaders?: Record<string, string>,
): RequestInit {
  const headers = { ...callerHeaders, ...consentHeaders }
  return {
    method: "POST",
    body: JSON.stringify(message),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  }
}

function bindCreator(message: MessageRequest, { browser, replayOnly, creator }: { browser: boolean; replayOnly: boolean; creator?: () => string | undefined }) {
  if (!browser || replayOnly) return
  if (message.idempotencyKey && message.revision === undefined && (message.delivery ?? "queue") === "queue") {
    message.browserCreator = creator?.()
  }
}

function messageError(body: Record<string, unknown>, grant: ReturnType<typeof publicNativeCheckGrant>): string | undefined {
  return messageIdentityError(body, grant) ?? messageTextError(body) ?? messageDeliveryError(body) ??
    parseMessageWorkOrder(body, String(body.text)).error ?? parseDelegationSubmission({
      text: String(body.text), delegation: body.delegation, workOrder: body.workOrder, delivery: body.delivery,
      replaceQueue: body.replaceQueue, revision: body.revision, nativeCheckGrant: body.nativeCheckGrant,
      idempotencyKey: body.idempotencyKey,
    }).error
}

function messageFromBody(
  body: Record<string, unknown>,
  grant: ReturnType<typeof publicNativeCheckGrant>,
): MessageRequest {
  return {
    ...(body.delivery !== undefined ? { delivery: body.delivery as MessageRequest["delivery"] } : {}),
    ...(body.replaceQueue !== undefined ? { replaceQueue: body.replaceQueue as boolean } : {}),
    text: body.text as string,
    workOrder: body.workOrder,
    ...(body.delegation !== undefined ? { delegation: body.delegation } : {}),
    transport: "http",
    revision: body.revision,
    model: body.model,
    ...(body.user ? { user: body.user as string } : {}),
    ...(body.idempotencyKey ? { idempotencyKey: body.idempotencyKey as string } : {}),
    ...(grant.valid && grant.grant ? { nativeCheckGrant: grant.grant } : {}),
  }
}

function messageIdentityError(
  body: Record<string, unknown>,
  grant: ReturnType<typeof publicNativeCheckGrant>,
): string | undefined {
  if (body.user !== undefined && typeof body.user !== "string") return "invalid user"
  if (body.idempotencyKey !== undefined && typeof body.idempotencyKey !== "string") return "invalid idempotencyKey"
  if (!grant.valid) return "invalid nativeCheckGrant"
  if (typeof body.idempotencyKey === "string" && !/^[A-Za-z0-9:_-]{1,128}$/.test(body.idempotencyKey)) {
    return "invalid idempotencyKey"
  }
  return undefined
}

function messageDeliveryError(body: Record<string, unknown>): string | undefined {
  if (body.delivery !== undefined && !["queue", "steer", "interrupt"].includes(body.delivery as string)) return "invalid delivery options"
  if (body.replaceQueue !== undefined && typeof body.replaceQueue !== "boolean") return "invalid delivery options"
  if (body.delivery === "steer" && body.replaceQueue !== undefined) return "invalid delivery options"
  return undefined
}
