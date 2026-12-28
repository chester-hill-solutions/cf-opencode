import { grantAction, ingress, publicMessageError } from "./blood/api-message-pipeline"
import type { Env } from "./env"
import type { MessageRequest } from "./conversation"
import { parseNativeCheckGrant, type NativeCheckGrantRequest } from "./conversation/requests"
import { SLACK_INTAKE_PATH, slackIntakeStub } from "./slack-intake"
import { parseObjectJson } from "./http-json"
import { parseMessageWorkOrder } from "./work-order"
import { parseDelegationSubmission } from "./delegation"

export function publicNativeCheckGrant(value: unknown): { valid: true; grant?: NativeCheckGrantRequest } | { valid: false } {
  if (grantAction(false, value) === 0) return { valid: true }
  const grant = parseNativeCheckGrant(value)
  return grant ? { valid: true, grant } : { valid: false }
}

export function slackIntakeRoute(request: Request, env: Env, key: string): Promise<Response> {
  if (request.method !== ingress.intake) return Promise.resolve(new Response(ingress.methodError, { status: ingress.methodStatus, headers: { allow: ingress.intake } }))
  return slackIntakeStub(env, key).fetch(`${ingress.settings}${SLACK_INTAKE_PATH}?key=${encodeURIComponent(key)}`)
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
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: ingress.bad })
  const body = parsed.value
  if (grantAction(browser, body.nativeCheckGrant) === 2) return Response.json({ error: ingress.operator }, { status: ingress.forbidden })
  const nativeCheckGrant = publicNativeCheckGrant(body.nativeCheckGrant)
  const error = messageError(body, nativeCheckGrant)
  if (error) return Response.json({ error }, { status: ingress.bad })
  const route = ingress.routes[replayOnly ? 1 : 0]
  if (route.record) recordConversation?.()
  const message = messageFromBody(body, nativeCheckGrant)
  bindCreator(message, { browser, replayOnly, creator })
  const res = await conversation.fetch(route.url, messageInit(message, callerHeaders, consentHeaders))
  return new Response(res.body, { status: res.status, headers: res.headers })
}

function messageInit(
  message: MessageRequest,
  callerHeaders?: Record<string, string>,
  consentHeaders?: Record<string, string>,
): RequestInit {
  const headers = { ...callerHeaders, ...consentHeaders }
  return {
    method: ingress.method,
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
  // Empty keys used to mean absent. Preserve user and grant validation precedence.
  if (body.idempotencyKey === "" && grant.valid && (body.user === undefined || typeof body.user === "string")) {
    return "invalid idempotencyKey"
  }
  const error = publicMessageError(body, grant.valid)
  if (error) return error
  return parseMessageWorkOrder(body, String(body.text)).error ?? parseDelegationSubmission({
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
    transport: ingress.transport,
    revision: body.revision,
    model: body.model,
    ...(body.user ? { user: body.user as string } : {}),
    ...(body.idempotencyKey ? { idempotencyKey: body.idempotencyKey as string } : {}),
    ...(grant.valid && grant.grant ? { nativeCheckGrant: grant.grant } : {}),
  }
}
