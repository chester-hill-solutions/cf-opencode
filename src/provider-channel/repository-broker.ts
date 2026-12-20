import { ACCOUNTING_POLICY_ID } from "../accounting-policy"
import { parseWorkspaceRepositoryReceipt, sameWorkspaceRepositorySelection } from "../workspace-repository"
import { sha256Hex } from "../control-auth"
import { authorizeProviderRequest, createProviderProxyGrant, PROVIDER_PROXY_HOST } from "../provider-egress"
import { brokerModel } from "./broker"
import { infer, type ModelHold } from "./model"
import { normalizeProviderRequest, serializeProviderReply } from "./protocol"
import { denied, envelopeUSD, repositoryAuthority, type RepositoryHost } from "./repository-broker-authority"
import { beginCall, brokerState, readSession, requireHold, settleCall, stopRepositoryBroker, update, type Session } from "./repository-broker-calls"
import { requireCheckPin } from "./repository-result-proof"
import { activeRepositorySession, claimRepositoryEffect } from "./repository-turn"
import { channelModel, type ProviderInput } from "./types"

const label = "repository-broker"
const refuse = (status = 403) => new Response(null, { status })
const pinned = /@sha256:[a-f0-9]{64}$/

// Caller owns the native lease and stages only the trusted pinned checkout.
// Fresh startup options are constructed here. Never merge inherited env,
// directory mounts, snapshots, browser hooks, account state or host secrets.
export async function prepareRepositoryBroker(host: RepositoryHost, image: string, interceptor: Fetcher) {
  const { container, storage } = host
  if (container.running || !pinned.test(image) || !container.inspect || !container.interceptOutboundHttp) throw denied()
  const { actor, fingerprint, key, revision, allocation, permissions, receipt } = await repositoryAuthority(host)
  const { token, scope } = await createProviderProxyGrant(key, channelModel)
  scope.expiresAt = Date.now() + 300_000
  await storage.transaction(async txn => {
    if (await txn.get(brokerState) !== undefined) throw denied()
    const sessionID = await activeRepositorySession(txn, allocation.turnID, receipt)
    if (!sessionID) throw denied()
    await txn.put(brokerState, { actor, fingerprint, scope, revision, allocation, image, sessionID, calls: [] } satisfies Session)
  })
  await container.interceptOutboundHttp(PROVIDER_PROXY_HOST, interceptor)
  const startup: ContainerStartupOptions = {
    image, enableInternet: false, env: { CONTROL_TOKEN: crypto.randomUUID() }, labels: { [label]: scope.tokenSHA256 },
  }
  return { startup, configure: { model: brokerModel, permissions, brokerToken: token, workspaceRepository: receipt } }
}

async function verifyBoot({ container }: RepositoryHost, saved: Session) {
  const info = await container.inspect()
  if (!container.running || info?.image !== saved.image || info.labels[label] !== saved.scope.tokenSHA256) throw denied()
}

async function verify(host: RepositoryHost, saved: Session, hold?: ModelHold) {
  const [current] = await Promise.all([repositoryAuthority(host), verifyBoot(host, saved)])
  if (current.fingerprint !== saved.fingerprint || current.key !== saved.scope.conversationID) throw denied()
  if (saved.scope.expiresAt <= Date.now() || current.revision !== saved.revision) throw denied()
  if (!current.generation || (saved.generation && current.generation !== saved.generation)) throw denied()
  if (hold) await requireHold(host, saved.actor, hold)
  await verifyOpen(host, saved, current.receipt)
  return current
}

async function verifyOpen(host: RepositoryHost, saved: Session, receipt: ReturnType<typeof parseWorkspaceRepositoryReceipt>) {
  const sessionID = await activeRepositorySession(host.storage, saved.allocation.turnID, receipt)
  if (!sessionID || sessionID !== saved.sessionID) throw denied()
  const latest = await readSession(host)
  if (latest.stop || latest.scope.expiresAt <= Date.now()) throw denied()
  if (latest.allocation?.envelopeUSD !== envelopeUSD || latest.fingerprint !== saved.fingerprint) throw denied()
}

/** The host must verify effective accounting policy and the signed-in
 * control path before forwarding these private configure/start responses. */
export async function confirmRepositoryBroker(host: RepositoryHost, configured: Response, started: Response) {
  if (!configured.ok || !started.ok) throw denied()
  const [config, proof] = await Promise.all([
    configured.json<{ ok: boolean; broker: string }>(),
    started.json<{ ok: boolean; opencodeGeneration: string; workspaceRepository: unknown; accountingPolicy: string }>(),
  ])
  if (config.ok !== true || config.broker !== "v1" || proof.ok !== true || proof.accountingPolicy !== ACCOUNTING_POLICY_ID) throw denied()
  const current = await verify(host, await readSession(host))
  const receipt = parseWorkspaceRepositoryReceipt(proof.workspaceRepository)
  if (current.generation !== proof.opencodeGeneration || receipt.bindingID !== current.receipt.bindingID) throw denied()
  if (!sameWorkspaceRepositorySelection(current.receipt, receipt)) throw denied()
  await update(host, saved => {
    if (saved.generation || saved.stop) throw denied()
    saved.generation = proof.opencodeGeneration
  })
}

async function dispatch(host: RepositoryHost, session: Session, input: ProviderInput) {
  if (!input.upstream) return refuse()
  await requireCheckPin(host, session)
  const digest = await sha256Hex(JSON.stringify(input.upstream))
  const hold = await beginCall(host, digest, session)
  if (typeof hold === "number") return refuse(hold === 429 ? 429 : 503)
  const { actor, revision } = session
  let attempted = false
  const beforeSend = async () => {
    await verify(host, session, hold)
    if (!session.generation || !await claimRepositoryEffect(host.storage, {
      turnID: session.allocation.turnID, sessionID: session.sessionID,
      generation: session.generation, callID: hold.reservationID,
    })) throw denied()
    attempted = true
    return true
  }
  const id = hold.reservationID
  const result = await infer(host.env, { ...actor, revision, beforeSend }, id, input.upstream)
  if (result.outcome !== "reported") {
    // A status code from the provider does not establish zero billable use.
    await stopRepositoryBroker(host, attempted ? "unknown" : "refused")
    if (!attempted) await settleCall(host, actor, hold)
    return refuse(502)
  }
  await settleCall(host, actor, hold, result.charge)
  await verify(host, session)
  return serializeProviderReply({
    kind: "chat", id: "chatcmpl-" + id, alias: channelModel, created: Math.floor(Date.now() / 1000),
    status: "completed", store: false, background: false, includeUsage: true, result: result.result,
  }, input.stream)
}

/** Private intercept target bound by the trusted host to one storage object.
 * No routing key, turn identity or provider credential from the repository. */
export async function repositoryBrokerRequest(host: RepositoryHost, request: Request) {
  try {
    const session = await readSession(host)
    if (!session.generation || session.stop) return refuse()
    const body = await authorizeProviderRequest(request, session.scope)
    if (body instanceof Response) return body
    const input = normalizeProviderRequest("chat", body, { mode: "model", alias: channelModel })
    if (input instanceof Response) return input
    await verify(host, session)
    return await dispatch(host, session, input)
  } catch { return refuse() }
}
