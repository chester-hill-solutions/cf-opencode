import { personalResultsAllowed } from "./browser-agent-access"
import { authenticateRequest, withSessionCookies, type AuthActor } from "./auth-session"
import { bytesToHex, constantTimeEqual, sha256Hex } from "./control-auth"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import type { TenancyDatabase } from "./tenancy"
import { conversationStub } from "./worker-routes"
import { WorkRunTransferStore } from "./work-run-transfer-store"
import {
  WORK_RUN_TRANSFER_ID, WORK_RUN_TRANSFER_OFFER_LIFETIME_MS, WORK_RUN_TRANSFER_PATH, WORK_RUN_TRANSFER_REPLY_LIMIT,
  WORK_RUN_TRANSFER_SOURCE_PATH, workRunTransferOfferInput, workRunTransferSnapshot, workRunTransferSourceSelection,
  type WorkRunTransferOffer, type WorkRunTransferOfferInput, type WorkRunTransferRecord, type WorkRunTransferResult, type WorkRunTransferSourceSelection,
} from "./work-run-transfer"

type OperatorRoute = "preview" | "create"
type RecipientRoute = { kind: "offer" | "result" | "claim"; id: string } | { kind: "list" }
type Route = { kind: OperatorRoute } | RecipientRoute
type TransferEnv = Env & { TENANCY: TenancyDatabase; BETTER_AUTH_SECRET: string }
type Recipient = { userID: string; tenantID: string; agentID: string; email: string }
const responseHeaders = { "cache-control": "private, no-store" }
const staticRoutes = new Map<string, Route>([
  [`${WORK_RUN_TRANSFER_PATH}/preview`, { kind: "preview" }],
  [`${WORK_RUN_TRANSFER_PATH}/offers`, { kind: "create" }],
  [`${WORK_RUN_TRANSFER_PATH}/results`, { kind: "list" }],
])
const itemCollections = new Map<string, "offer" | "result">([["offers", "offer"], ["results", "result"]])

function json(body: unknown, status = 200): Response { return Response.json(body, { status, headers: responseHeaders }) }
function unavailable(): Response { return json({ error: "work_result_unavailable" }, 404) }
function disabled(): Response { return json({ error: "work_transfer_unavailable" }, 503) }

function routeFor(path: string): Route | undefined {
  const staticRoute = staticRoutes.get(path)
  if (staticRoute) return staticRoute
  const [collection, id, action, ...rest] = path.slice(WORK_RUN_TRANSFER_PATH.length + 1).split("/")
  if (rest.length || !collection || !id || !WORK_RUN_TRANSFER_ID.test(id)) return undefined
  if (collection === "offers" && action === "claim") return { kind: "claim", id }
  const kind = itemCollections.get(collection)
  return kind && action === undefined ? { kind, id } : undefined
}

function requiredMethod(route: Route): "GET" | "POST" { return ["offer", "result", "list"].includes(route.kind) ? "GET" : "POST" }

function configured(env: Env): env is TransferEnv { return Boolean(env.TENANCY && env.BETTER_AUTH_SECRET && env.BETTER_AUTH_SECRET.length >= 32) }

async function parseBody(request: Request): Promise<unknown> {
  try { return await readBoundedJsonResponse(new Response(request.body), 4096, 5000) }
  catch { return undefined }
}

async function recipientHash(secret: string, email: string): Promise<string> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`work-result-recipient-v1\0${email}`))
  return bytesToHex(new Uint8Array(mac))
}

async function sourceSnapshot(env: TransferEnv, selected: WorkRunTransferSourceSelection) {
  const source = await conversationStub(env, selected.sourceConversation)
    .fetch(`https://conversation${WORK_RUN_TRANSFER_SOURCE_PATH}${selected.sourceTurnID}`)
  if (source.status === 404 || source.status === 409) return undefined
  if (!source.ok) throw new Error("Retained Work result is unavailable")
  const parsed = workRunTransferSnapshot.parse(await readBoundedJsonResponse(source, WORK_RUN_TRANSFER_REPLY_LIMIT * 6 + 1024, 5000))
  if (parsed.source.turnID !== selected.sourceTurnID || parsed.source.replySHA256 !== await sha256Hex(parsed.reply)) {
    throw new Error("Retained Work result could not be verified")
  }
  return parsed
}

async function preview(request: Request, env: TransferEnv): Promise<Response> {
  const selection = workRunTransferSourceSelection.safeParse(await parseBody(request))
  if (!selection.success) return json({ error: "invalid_transfer_source" }, 400)
  const snapshot = await sourceSnapshot(env, selection.data)
  return snapshot ? json(snapshot) : json({ error: "transfer_source_unavailable" }, 409)
}

function sameOffer(record: WorkRunTransferRecord, input: WorkRunTransferOfferInput, recipientSHA256: string): boolean {
  return record.sourceConversation === input.sourceConversation && record.source.turnID === input.sourceTurnID &&
    record.source.replySHA256 === input.expectedReplySHA256 && constantTimeEqual(record.recipientSHA256, recipientSHA256)
}

function offerReceipt(record: WorkRunTransferRecord, status: number): Response {
  return json({ offer: { id: record.id, expiresAt: record.expiresAt, source: record.source, claimedAt: record.claimedAt },
    claimPath: `/workspace/#claim=${record.id}` }, status)
}

function offerReplay(record: WorkRunTransferRecord, input: WorkRunTransferOfferInput, recipientSHA256: string): Response {
  return sameOffer(record, input, recipientSHA256) ? offerReceipt(record, 200) : json({ error: "transfer_request_conflict" }, 409)
}

async function createOffer(request: Request, env: TransferEnv): Promise<Response> {
  const parsed = workRunTransferOfferInput.safeParse(await parseBody(request))
  if (!parsed.success) return json({ error: "invalid_transfer_offer" }, 400)
  const input = parsed.data
  const store = new WorkRunTransferStore(env.TENANCY)
  const [prior, recipientSHA256] = await Promise.all([store.offerByRequest(input.requestID), recipientHash(env.BETTER_AUTH_SECRET, input.recipientEmail)])
  if (prior) return offerReplay(prior, input, recipientSHA256)
  const snapshot = await sourceSnapshot(env, input)
  if (!snapshot || snapshot.source.replySHA256 !== input.expectedReplySHA256) return json({ error: "transfer_source_changed" }, 409)

  const id = crypto.randomUUID()
  const record = await store.insert({ id, requestID: input.requestID, sourceConversation: input.sourceConversation,
    recipientSHA256, expiresAt: Date.now() + WORK_RUN_TRANSFER_OFFER_LIFETIME_MS, ...snapshot,
    claimedAt: null, claimedTenantID: null, claimedUserID: null })
  return record.id === id ? offerReceipt(record, 201) : offerReplay(record, input, recipientSHA256)
}

async function resolveRecipient(db: TenancyDatabase, actor: AuthActor): Promise<Recipient | undefined> {
  if (actor.kind !== "session" || !actor.binding) return undefined
  const { userID, binding: { tenantID, agentID } } = actor
  const account = await db.prepare(`SELECT lower(trim(u.email)) AS email FROM "user" u
    JOIN tenants t ON t.owner_user_id = u.id JOIN agents a ON a.tenant_id = t.id
    WHERE u.id = ?1 AND t.id = ?2 AND a.id = ?3 AND u.email_verified = 1`).bind(userID, tenantID, agentID).first<{ email: string }>()
  return account?.email ? { userID, tenantID, agentID, email: account.email } : undefined
}

function owned(record: WorkRunTransferRecord, recipient: Recipient): boolean {
  return record.claimedAt !== null && record.claimedTenantID === recipient.tenantID && record.claimedUserID === recipient.userID
}

async function resultFor(record: WorkRunTransferRecord | undefined, recipient: Recipient): Promise<Response> {
  if (!record || !owned(record, recipient) || record.claimedAt === null) return unavailable()
  const snapshot = await verifiedResultSnapshot(record)
  return snapshot ? json({ result: { id: record.id, claimedAt: record.claimedAt, ...snapshot } satisfies WorkRunTransferResult }) : unavailable()
}

async function verifiedResultSnapshot(record: WorkRunTransferRecord) {
  const snapshot = workRunTransferSnapshot.safeParse({ source: record.source, reply: record.reply })
  if (snapshot.success && snapshot.data.source.replySHA256 === await sha256Hex(snapshot.data.reply)) return snapshot.data
  return undefined
}

async function offerFor(record: WorkRunTransferRecord | undefined): Promise<Response> {
  if (!record) return unavailable()
  const snapshot = await verifiedResultSnapshot(record)
  return snapshot ? json({ offer: { id: record.id, expiresAt: record.expiresAt, claimedAt: record.claimedAt, ...snapshot } satisfies WorkRunTransferOffer }) : unavailable()
}

async function personalRecipient(request: Request, env: TransferEnv, actor: AuthActor) {
  if (!await personalResultsAllowed(request, env, actor)) return
  return resolveRecipient(env.TENANCY, actor)
}

async function recipientRoute(route: RecipientRoute, request: Request, env: TransferEnv, actor: AuthActor): Promise<Response> {
  const recipient = await personalRecipient(request, env, actor)
  if (!recipient) return unavailable()
  const store = new WorkRunTransferStore(env.TENANCY)
  if (route.kind === "list") return json({ results: await store.listClaimed(recipient) })
  const recipientSHA256 = route.kind === "result" ? null : await recipientHash(env.BETTER_AUTH_SECRET, recipient.email)
  const scope = { id: route.id, now: Date.now(), recipientSHA256, ...recipient }
  if (route.kind === "offer") return offerFor(await store.recipientOffer(scope))
  if (route.kind === "result") return resultFor(await store.recipientOffer(scope), recipient)
  if (request.body || recipientSHA256 === null) return json({ error: "invalid_transfer_claim" }, 400)
  const offer = await store.recipientOffer(scope)
  if (!offer) return unavailable()
  const snapshot = await verifiedResultSnapshot(offer)
  if (!snapshot) return unavailable()
  return resultFor(await store.claim({ ...scope, now: Date.now(), recipientSHA256, snapshot }), recipient)
}

function isRecipientRoute(route: Route): route is RecipientRoute { return route.kind !== "preview" && route.kind !== "create" }

async function authorizedRoute(route: Route, request: Request, env: TransferEnv): Promise<Response> {
  const auth = await authenticateRequest(request, env)
  if (!auth.ok) return auth.response
  const actor = auth.actor
  if (isRecipientRoute(route)) return withSessionCookies(await recipientRoute(route, request, env, actor), actor)
  if (actor.kind !== "bearer" || actor.token !== "api") return unavailable()
  return route.kind === "preview" ? preview(request, env) : createOffer(request, env)
}

/** Offer preview is passive. Only the named, verified destination owner can claim. */
export function workRunTransferRoute(request: Request, env: Env, pathname: string): Promise<Response> | undefined {
  if (pathname !== WORK_RUN_TRANSFER_PATH && !pathname.startsWith(`${WORK_RUN_TRANSFER_PATH}/`)) return undefined
  const route = routeFor(pathname)
  if (!route || new URL(request.url).search) return Promise.resolve(unavailable())
  if (request.method !== requiredMethod(route)) return Promise.resolve(new Response(null, { status: 405,
    headers: { ...responseHeaders, allow: requiredMethod(route) } }))
  if (!configured(env)) return Promise.resolve(disabled())
  return authorizedRoute(route, request, env).catch(disabled)
}
