import { z } from "zod"
import { personalResultsAllowed } from "./browser-agent-access"
import { authenticateRequest, withSessionCookies, type AuthActor } from "./auth-session"
import { transferBody } from "./blood/api-work-run-transfer-route"
import { workRunTransferRouteBackend as backend } from "./blood/api-work-run-transfer-route"
import { bytesToHex, sha256Hex } from "./control-auth"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import type { TenancyDatabase } from "./tenancy"
import { conversationStub } from "./worker-routes"
import { WorkRunTransferStore } from "./work-run-transfer-store"
import {
  WORK_RUN_TRANSFER_OFFER_LIFETIME_MS, WORK_RUN_TRANSFER_REPLY_LIMIT,
  WORK_RUN_TRANSFER_SOURCE_PATH, workRunTransferSnapshot,
  type WorkRunTransferRecord,
  type WorkRunTransferSnapshot, type WorkRunTransferSourceSelection,
} from "./work-run-transfer"

type RouteKind = "preview" | "create" | "offer" | "result" | "claim" | "list"
type Recipient = { userID: string; tenantID: string; agentID: string; email: string }
interface Route { kind: RouteKind; id: string; recipient: boolean }
interface TransferContext { tenancy: TenancyDatabase; secret: string }
interface RouteCall { request: Request; env: Env; actor: AuthActor; context: TransferContext }
interface ReplyPlan { status: number; cacheControl: string; body: string; allow: string }
interface ResultOwner {
  claimedAtNull: boolean
  claimedTenantID: string | null
  claimedUserID: string | null
  recipientTenantID: string
  recipientUserID: string
}

function replyPlan(plan: ReplyPlan): Response {
  if (plan.allow) {
    return new Response(null, { status: plan.status, headers: { "cache-control": plan.cacheControl, allow: plan.allow } })
  }
  return Response.json(JSON.parse(plan.body), { status: plan.status, headers: { "cache-control": plan.cacheControl } })
}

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

async function sourceSnapshot(env: Env, selected: WorkRunTransferSourceSelection): Promise<WorkRunTransferSnapshot | undefined> {
  const source = await conversationStub(env, selected.sourceConversation)
    .fetch(`https://conversation${WORK_RUN_TRANSFER_SOURCE_PATH}${selected.sourceTurnID}`)
  const status = backend.workRunTransferSourceStatus({ status: source.status, ok: source.ok })
  if (status.action === "unavailable") return undefined
  if (status.action === "throw") throw new Error(status.error)
  const parsed = workRunTransferSnapshot.parse(await readBoundedJsonResponse(source, WORK_RUN_TRANSFER_REPLY_LIMIT * 6 + 1024, 5000))
  let gate = backend.workRunTransferSourceVerify({
    turnIDMatches: parsed.source.turnID === selected.sourceTurnID,
    hashPresent: false, expectedHash: "", actualHash: "",
  })
  if (gate.action === "hash") {
    const actual = await sha256Hex(parsed.reply)
    gate = backend.workRunTransferSourceVerify({
      turnIDMatches: true, hashPresent: true, expectedHash: parsed.source.replySHA256, actualHash: actual,
    })
  }
  if (gate.action !== "verified") throw new Error(gate.error)
  return parsed
}

async function preview(request: Request, env: Env): Promise<Response> {
  const selection = transferBody(false, await parseBody(request), z.regexes.email)
  const gate = backend.workRunTransferRequestGate({ routeKind: "preview", valid: Boolean(selection) })
  if (!selection || gate.action !== "proceed") return replyPlan(gate)
  const snapshot = await sourceSnapshot(env, selection)
  return replyPlan(backend.workRunTransferPreviewReply({
    snapshotPresent: snapshot !== undefined,
    snapshot: snapshot ?? null,
  }))
}

async function createOffer(request: Request, env: Env, context: TransferContext): Promise<Response> {
  const input = transferBody(true, await parseBody(request), z.regexes.email)
  const gate = backend.workRunTransferRequestGate({ routeKind: "create", valid: Boolean(input) })
  if (!input || gate.action !== "proceed") return replyPlan(gate)
  const store = new WorkRunTransferStore(context.tenancy)
  const [prior, recipientSHA256] = await Promise.all([
    store.offerByRequest(input.requestID),
    recipientHash(context.secret, input.recipientEmail),
  ])
  if (prior) return replyPlan(backend.workRunTransferOfferReplay({ record: prior, input, recipientSHA256 }))
  const snapshot = await sourceSnapshot(env, input)
  if (!snapshot) {
    return replyPlan(backend.workRunTransferCreateSourceGate({
      snapshotPresent: false, snapshotReplySHA256: "", expectedReplySHA256: input.expectedReplySHA256,
    }))
  }
  const sourceGate = backend.workRunTransferCreateSourceGate({
    snapshotPresent: true,
    snapshotReplySHA256: snapshot.source.replySHA256,
    expectedReplySHA256: input.expectedReplySHA256,
  })
  if (sourceGate.action !== "proceed") return replyPlan(sourceGate)
  const id = crypto.randomUUID()
  const record = await store.insert({
    id, requestID: input.requestID, sourceConversation: input.sourceConversation,
    recipientSHA256, expiresAt: Date.now() + WORK_RUN_TRANSFER_OFFER_LIFETIME_MS, ...snapshot,
    claimedAt: null, claimedTenantID: null, claimedUserID: null,
  })
  return replyPlan(backend.workRunTransferOfferInsertReply({ record, input, recipientSHA256, requestedID: id }))
}

async function resolveRecipient(db: TenancyDatabase, actor: AuthActor): Promise<Recipient | undefined> {
  if (actor.kind !== "session" || !actor.binding) return undefined
  const { userID, binding: { tenantID, agentID } } = actor
  const account = await db.prepare(`SELECT lower(trim(u.email)) AS email FROM "user" u
    JOIN tenants t ON t.owner_user_id = u.id JOIN agents a ON a.tenant_id = t.id
    WHERE u.id = ?1 AND t.id = ?2 AND a.id = ?3 AND u.email_verified = 1`).bind(userID, tenantID, agentID).first<{ email: string }>()
  return account?.email ? { userID, tenantID, agentID, email: account.email } : undefined
}

async function verifiedResultSnapshot(record: WorkRunTransferRecord): Promise<WorkRunTransferSnapshot | undefined> {
  const snapshot = workRunTransferSnapshot.safeParse({ source: record.source, reply: record.reply })
  const initial = backend.workRunTransferSnapshotVerify({
    valid: snapshot.success, hashPresent: false, expectedHash: "", actualHash: "",
  })
  if (!snapshot.success || initial.action === "invalid") return undefined
  if (initial.action !== "hash") return initial.action === "verified" ? snapshot.data : undefined
  const actual = await sha256Hex(snapshot.data.reply)
  const verified = backend.workRunTransferSnapshotVerify({
    valid: true, hashPresent: true, expectedHash: snapshot.data.source.replySHA256, actualHash: actual,
  })
  return verified.action === "verified" ? snapshot.data : undefined
}

async function offerFor(record: WorkRunTransferRecord | undefined): Promise<Response> {
  if (!record) return replyPlan(backend.workRunTransferUnavailableReply())
  const snapshot = await verifiedResultSnapshot(record)
  return replyPlan(backend.workRunTransferOfferReply({
    present: true, verified: snapshot !== undefined, id: record.id, expiresAt: record.expiresAt,
    claimedAt: record.claimedAt, source: snapshot ? snapshot.source : null, reply: snapshot ? snapshot.reply : null,
  }))
}

async function resultFor(record: WorkRunTransferRecord | undefined, recipient: Recipient): Promise<Response> {
  if (!record) {
    return replyPlan(backend.workRunTransferResultGate({
      present: false, claimedAtNull: true, claimedTenantID: null, claimedUserID: null,
      recipientTenantID: recipient.tenantID, recipientUserID: recipient.userID,
    }))
  }
  const owner: ResultOwner = {
    claimedAtNull: record.claimedAt === null,
    claimedTenantID: record.claimedTenantID,
    claimedUserID: record.claimedUserID,
    recipientTenantID: recipient.tenantID,
    recipientUserID: recipient.userID,
  }
  const gate = backend.workRunTransferResultGate({ present: true, ...owner })
  if (gate.action !== "proceed") return replyPlan(gate)
  const snapshot = await verifiedResultSnapshot(record)
  return replyPlan(backend.workRunTransferResultReply({
    present: true, ...owner, verified: snapshot !== undefined, id: record.id,
    claimedAt: record.claimedAt, source: snapshot ? snapshot.source : null, reply: snapshot ? snapshot.reply : null,
  }))
}

async function personalRecipient(request: Request, env: Env, actor: AuthActor, tenancy: TenancyDatabase) {
  if (!await personalResultsAllowed(request, env, actor)) return
  return resolveRecipient(tenancy, actor)
}

async function recipientRoute(route: Route, call: RouteCall): Promise<Response> {
  const { request, env, actor, context } = call
  const recipient = await personalRecipient(request, env, actor, context.tenancy)
  if (!recipient) return replyPlan(backend.workRunTransferUnavailableReply())
  const store = new WorkRunTransferStore(context.tenancy)
  const plan = backend.workRunTransferRecipientPlan({ routeKind: route.kind })
  if (plan.branch === "list") {
    return replyPlan(backend.workRunTransferListReply({ results: await store.listClaimed(recipient) }))
  }
  const recipientSHA256 = plan.hashRequired ? await recipientHash(context.secret, recipient.email) : null
  const scope = { id: route.id, now: Date.now(), recipientSHA256, ...recipient }
  if (plan.branch === "offer") return offerFor(await store.recipientOffer(scope))
  if (plan.branch === "result") return resultFor(await store.recipientOffer(scope), recipient)
  const claimGate = backend.workRunTransferClaimRequestGate({
    routeKind: route.kind,
    hasBody: Boolean(request.body),
    hashPresent: recipientSHA256 !== null,
  })
  if (claimGate.action !== "proceed" || recipientSHA256 === null) return replyPlan(claimGate)
  const offer = await store.recipientOffer(scope)
  if (!offer) return replyPlan(backend.workRunTransferUnavailableReply())
  const snapshot = await verifiedResultSnapshot(offer)
  if (!snapshot) return replyPlan(backend.workRunTransferUnavailableReply())
  const claimed = await store.claim({ ...scope, now: Date.now(), recipientSHA256, snapshot })
  return resultFor(claimed, recipient)
}

async function authorizedRoute(
  route: Route,
  request: Request,
  env: Env,
  context: TransferContext,
): Promise<Response> {
  const auth = await authenticateRequest(request, env)
  if (!auth.ok) return auth.response
  const actor = auth.actor
  const gate = backend.workRunTransferAuthGate({
    recipient: route.recipient,
    // The Blood gate names the operator credential bearer/api.
    kind: actor.kind === "operator" ? "bearer" : actor.kind,
    token: actor.kind === "operator" ? "api" : "",
  })
  if (gate.action === "recipient") {
    return withSessionCookies(await recipientRoute(route, { request, env, actor, context }), actor)
  }
  if (gate.action === "operator") {
    return route.kind === "preview" ? preview(request, env) : createOffer(request, env, context)
  }
  return replyPlan(gate)
}

/** Offer preview is passive. Only the named, verified destination owner can claim. */
export function workRunTransferRoute(request: Request, env: Env, pathname: string): Promise<Response> | undefined {
  const tenancy = env.TENANCY
  const secret = typeof env.BETTER_AUTH_SECRET === "string" ? env.BETTER_AUTH_SECRET : ""
  const plan = backend.workRunTransferRoutePlan({
    pathname,
    hasQuery: Boolean(new URL(request.url).search),
    method: request.method,
    tenancy: Boolean(tenancy),
    secret,
  })
  if (plan.action === "pass") return undefined
  if (plan.action !== "authenticate") return Promise.resolve(replyPlan(plan))
  if (!tenancy || !secret) return Promise.resolve(replyPlan(backend.workRunTransferDisabledReply()))
  const route: Route = { kind: plan.route, id: plan.id, recipient: plan.recipient }
  return authorizedRoute(route, request, env, { tenancy, secret })
    .catch(() => replyPlan(backend.workRunTransferDisabledReply()))
}
