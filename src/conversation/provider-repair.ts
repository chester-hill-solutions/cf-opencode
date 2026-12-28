import type { CredentialEntry } from "@opencode/client"
import { makeClient } from "../opencode"
import type { ContainerPort } from "../opencode"
import { portFetch } from "../opencode"
import type { ConversationStore } from "../state"
import type { ConversationCheckpoints } from "./checkpoints"
import { archiveMetadata } from "../archive-metadata"
import { encryptBytes } from "../archive-crypto"
import { readWorkspaceCheckBytes } from "./workspace-checks"
import { providerRepairBackend as backend } from "../blood/api-provider-repair"
import type { ProviderRepairDecisionJson, ProviderRepairPreviewFieldsJson } from "../blood/api-provider-repair"

const PR = backend.providerRepairConstants()
const PREFIX = PR.prefix, PENDING = PR.pending, LATEST = PR.latest
type Client = ReturnType<typeof makeClient>
type KeyCredential = CredentialEntry & { value: Extract<CredentialEntry["value"], { type: "key" }> }
interface RepairRequest { requestID: string; previewID: string; sourceCredentialID: string; expectedCurrentCredentialID: string }
interface Repair extends RepairRequest {
  schemaVersion: 1; status: "pending" | "complete"; createdAt: number; completedAt: number | null
  sourceFingerprint: string; previousFingerprint: string; sessionID: string | null; repositoryBindingID: string | null
}
type Preview = { previewID: string } & ProviderRepairPreviewFieldsJson
export class ProviderRepairError extends Error { constructor(readonly code: string, readonly status = 409) { super(code) } }
interface Options {
  id: string; storage: DurableObjectStorage; store: ConversationStore; bucket: R2Bucket
  checkpoints: Pick<ConversationCheckpoints, "cryptoKey" | "decryptBody" | "captureOwned" | "keyId">
  enabled(): boolean
  admission<T>(task: () => Promise<T>): Promise<T>
  usage<T>(task: () => Promise<T>): Promise<T>
  exclusive<T>(task: () => Promise<T>): Promise<T>
  warmPort(): ContainerPort | undefined
  prepareOwned(): Promise<ContainerPort>
  blocked(): Promise<boolean>
  stopStream(): Promise<boolean>
  source(): Promise<unknown>
}
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } })
function raise<T>(result: ProviderRepairDecisionJson<T>): T {
  if (!result.ok) throw new ProviderRepairError(result.code, result.status)
  return result.value
}
function gate(result: ProviderRepairDecisionJson<unknown>): void {
  if (!result.ok) throw new ProviderRepairError(result.code, result.status)
}
function refuse(result: ProviderRepairDecisionJson<unknown>): never {
  gate(result)
  throw new Error("Blood provider-repair gate unexpectedly allowed the request")
}
const cryptoEncoder = new TextEncoder()
async function shaText(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", cryptoEncoder.encode(text))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("")
}
async function sha(value: unknown): Promise<string> {
  return shaText(raise(backend.providerRepairStable({ value: value === undefined ? { __aboiteauUndefined__: true } : value })))
}
function keyCredential(value: unknown): KeyCredential {
  return raise(backend.providerRepairKeyCredential<KeyCredential>({ value: value ?? null }))
}
function parseRequest(value: unknown): RepairRequest {
  return raise(backend.providerRepairParseRequest({ value: value ?? null }))
}
function parseRepair(value: unknown): Repair {
  return raise(backend.providerRepairParseRepair({ value: value ?? null }))
}

/** Explicit canary-only repair. Automatic onboarding synchronization remains additive. */
export class ConversationProviderRepair {
  active = false
  constructor(private readonly options: Options) {}
  private async get(id: string): Promise<Repair | undefined> { const value = await this.options.storage.get(PREFIX + id); return value === undefined ? undefined : parseRepair(value) }
  async hasPending(): Promise<boolean> {
    const id = await this.options.storage.get<string>(PENDING)
    const row = id === undefined ? undefined : await this.options.storage.get<unknown>(PREFIX + id)
    return raise(backend.providerRepairHasPending({ pendingPresent: id !== undefined, rowPresent: row !== undefined, row: row ?? null }))
  }
  private async eligible(allowCheckpointPending = false): Promise<void> {
    const state = await this.options.store.get()
    gate(backend.providerRepairEligible({ blocked: await this.options.blocked(), state, allowCheckpointPending }))
  }
  private async identity(): Promise<{ sessionID: string | null; repositoryBindingID: string | null }> {
    const state = await this.options.store.get()
    return raise(backend.providerRepairIdentity({ state }))
  }
  private async selected(client: Client): Promise<KeyCredential> {
    const [credentials, integration] = await Promise.all([client.credential.list(), client.integration.get({ integrationID: "opencode", location: { directory: "/workspace" } })])
    return raise(backend.providerRepairSelected<KeyCredential>({ credentials: credentials ?? null, integration: integration ?? null }))
  }
  private async source(id: string): Promise<KeyCredential> {
    const value = await this.options.source()
    return raise(backend.providerRepairSource<KeyCredential>({ value: value ?? null, id }))
  }
  private async preview(client: Client, sourceID: string): Promise<Preview> {
    const [source, current, identity] = await Promise.all([this.source(sourceID), this.selected(client), this.identity()])
    const [sourceFingerprint, previousFingerprint] = await Promise.all([sha(source.value), sha(current.value)])
    const plan = raise(backend.providerRepairPreviewPlan({ source, current, identity, sourceFingerprint, previousFingerprint }))
    const previewID = await shaText(plan.hashInput)
    return { previewID, ...plan.preview }
  }
  private capsuleKey(row: Repair): string { return backend.providerRepairCapsuleKey({ id: this.options.id, requestID: row.requestID }) }
  private async capsule(row: Repair, cryptoKey: CryptoKey, mayWrite = true): Promise<KeyCredential> {
    const key = this.capsuleKey(row)
    const object = await this.options.bucket.get(key)
    if (object) {
      const metadataGate = backend.providerRepairCapsuleReadGate({
        objectPresent: true,
        customMetadata: object.customMetadata ?? null,
        previewID: row.previewID,
        size: object.size,
        mayWrite,
      })
      if (!metadataGate.ok) {
        void object.body.cancel().catch(() => {})
        throw new ProviderRepairError(metadataGate.code, metadataGate.status)
      }
      const clear = await this.options.checkpoints.decryptBody(object.body, true, object.customMetadata)
      const credential = keyCredential(JSON.parse(new TextDecoder().decode(await readWorkspaceCheckBytes(clear, 24000))))
      const fingerprint = await sha(credential.value)
      gate(backend.providerRepairCapsuleBundleGate({
        credentialID: credential.id,
        sourceCredentialID: row.sourceCredentialID,
        actualFingerprint: fingerprint,
        sourceFingerprint: row.sourceFingerprint,
      }))
      return credential
    }
    gate(backend.providerRepairCapsuleReadGate({ objectPresent: false, mayWrite }))
    const credential = await this.source(row.sourceCredentialID)
    const fingerprint = await sha(credential.value)
    gate(backend.providerRepairSourceFingerprintGate({ actualFingerprint: fingerprint, expectedFingerprint: row.sourceFingerprint }))
    const encrypted = await encryptBytes(new TextEncoder().encode(JSON.stringify(credential)), cryptoKey)
    await this.options.bucket.put(key, encrypted, { customMetadata: archiveMetadata({ encrypted: "1", kind: PR.bundleKind, previewID: row.previewID }, await this.options.checkpoints.keyId()) })
    // Read through authenticated storage before changing the Linux credential store.
    return this.capsule(row, cryptoKey, false)
  }
  private async checkpoint(): Promise<void> {
    await this.options.store.patch({ checkpointStateFingerprint: undefined })
    gate(backend.providerRepairCaptureGate({ captured: await this.options.checkpoints.captureOwned() }))
    const state = await this.options.store.get()
    gate(backend.providerRepairCheckpointVerified({ state }))
  }
  async clear(): Promise<void> {
    for (const name of (await this.options.storage.list({ prefix: PREFIX })).keys()) await this.options.storage.delete(name)
    await this.options.storage.delete([PENDING, LATEST])
  }
  private async verifyPreparedRow(latest: string, port: ContainerPort): Promise<void> {
    const raw = await this.options.storage.get<unknown>(PREFIX + latest)
    const row = raise(backend.providerRepairVerifyRow({ rowPresent: raw !== undefined, row: raw ?? null }))
    await this.verifyRestoredSelected(row, port)
  }
  private async verifyRestoredSelected(row: Repair, port: ContainerPort): Promise<void> {
    const selected = await this.selected(makeClient(portFetch(port)))
    gate(backend.providerRepairRestoredGate({ selectedID: selected.id, selectedFingerprint: await sha(selected.value), row }))
  }
  async verifyPrepared(port: ContainerPort): Promise<void> {
    const latest = await this.options.storage.get<string>(LATEST)
    if (!latest || !backend.providerRepairLatestTruthy({ latest })) return
    await this.verifyPreparedRow(latest, port)
  }
  private async requireCryptoKey(): Promise<CryptoKey> {
    const stopped = await this.options.stopStream()
    if (!stopped) refuse(backend.providerRepairPrepareGate({ stopStreamResolved: false, cryptoKeyPresent: false }))
    const key = await this.options.checkpoints.cryptoKey()
    if (!key) refuse(backend.providerRepairPrepareGate({ stopStreamResolved: true, cryptoKeyPresent: false }))
    return key
  }
  private async createPendingRow(body: RepairRequest, client: Client): Promise<Repair> {
    const hasPending = await this.hasPending()
    if (hasPending) refuse(backend.providerRepairPendingGate({ hasPending }))
    const preview = await this.preview(client, body.sourceCredentialID)
    gate(backend.providerRepairPreviewMatchGate({ preview, body }))
    const row = raise(backend.providerRepairNewRepair<Repair>({ body, preview, createdAt: Date.now() }))
    const saved = row
    await this.options.storage.transaction(async txn => {
      const pendingValue = await txn.get(PENDING)
      if (pendingValue) refuse(backend.providerRepairPendingLimitGate({ pending: pendingValue, listSize: 0 }))
      const listed = await txn.list({ prefix: PREFIX, limit: 21 })
      gate(backend.providerRepairPendingLimitGate({ pending: null, listSize: listed.size }))
      await txn.put(PREFIX + saved.requestID, saved); await txn.put(PENDING, saved.requestID)
    })
    return row
  }
  private async rotateIfNeeded(row: Repair, client: Client, credential: KeyCredential): Promise<KeyCredential> {
    const current = await this.selected(client)
    const decision = raise(backend.providerRepairCurrentGate({ currentID: current.id, currentFingerprint: await sha(current.value), row }))
    if (decision !== "rotate") return current
    await this.checkpoint()
    const credentials = await client.credential.list()
    const prior = raise(backend.providerRepairPriorSelection<KeyCredential>({ credentials: credentials ?? null, sourceCredentialID: row.sourceCredentialID }))
    if (prior.present) {
      gate(backend.providerRepairDestinationFingerprintGate({
        actualFingerprint: await sha(prior.credential.value),
        expectedFingerprint: row.sourceFingerprint,
      }))
    } else {
      await client.credential.create(backend.providerRepairCreateRequest<KeyCredential["value"]>({ credential }))
    }
    await client.credential.activate(backend.providerRepairActivateRequest({ credential }))
    return this.selected(client)
  }
  private async commitComplete(complete: Repair): Promise<void> {
    await this.options.storage.transaction(async txn => {
      const pendingValue = await txn.get(PENDING)
      gate(backend.providerRepairPendingChangedGate({ pending: pendingValue ?? null, requestID: complete.requestID }))
      await txn.put(PREFIX + complete.requestID, complete); await txn.put(LATEST, complete.requestID); await txn.delete(PENDING)
    })
  }
  private async previewResponse(sourceID: string): Promise<Response> {
    const hasPending = await this.hasPending()
    if (hasPending) refuse(backend.providerRepairPendingGate({ hasPending }))
    const port = this.options.warmPort()
    if (!port) refuse(backend.providerRepairWarmGate({ warmPortPresent: false }))
    return reply(backend.providerRepairPreviewReply({ preview: await this.preview(makeClient(portFetch(port)), sourceID) }))
  }
  private async completeRepair(body: RepairRequest, existing: Repair | undefined): Promise<Response> {
    const key = await this.requireCryptoKey()
    return this.completeWithKey(body, existing, key)
  }
  private async completeWithKey(body: RepairRequest, existing: Repair | undefined, key: CryptoKey): Promise<Response> {
    const port = await this.options.prepareOwned(), client = makeClient(portFetch(port))
    const row = existing ?? await this.createPendingRow(body, client)
    gate(backend.providerRepairHistoryGate({ identity: await this.identity(), row }))
    const credential = await this.capsule(row, key)
    const current = await this.rotateIfNeeded(row, client, credential)
    gate(backend.providerRepairActivationGate({
      selectedID: current.id,
      selectedFingerprint: await sha(current.value),
      row,
    }))
    // Ordinary lifecycle checkpointing; never overwrite the global account seed.
    await this.checkpoint()
    gate(backend.providerRepairHistoryGate({ identity: await this.identity(), row }))
    const complete = backend.providerRepairCompleteRow<Repair>({ row, completedAt: Date.now() })
    await this.commitComplete(complete)
    return reply(backend.providerRepairResultReply<Repair>({ repair: complete, historical: false }))
  }
  private async execute(body: RepairRequest | undefined, sourceID: string): Promise<Response> {
    const existing = body ? await this.get(body.requestID) : undefined
    const existingPlan = raise(backend.providerRepairExistingPlan<Repair>({
      bodyPresent: body !== undefined,
      body: body ?? null,
      existing: existing ?? null,
    }))
    if (existingPlan.action === "historical") {
      return reply(backend.providerRepairResultReply<Repair>({ repair: existingPlan.repair, historical: true }))
    }
    await this.eligible(existingPlan.allowCheckpointPending)
    this.active = true
    try {
      return body ? await this.completeRepair(body, existing) : await this.previewResponse(sourceID)
    } finally { this.active = false }
  }
  private async dispatch(request: Request, url: URL, getRequest: boolean): Promise<Response> {
    if (getRequest) {
      const id = raise(backend.providerRepairGetRequestGate({ requestID: url.searchParams.get("requestID") ?? "" }))
      return reply(backend.providerRepairGetReply<Repair>({ repair: await this.get(id) ?? null }))
    }
    const body = request.method === "POST" ? parseRequest(JSON.parse(new TextDecoder().decode(await readWorkspaceCheckBytes(request.body, 16384)))) : undefined
    const sourceID = raise(backend.providerRepairSourceSelect({ body: body ?? null, query: url.searchParams.get("sourceCredentialID") }))
    return this.options.admission(() => this.options.usage(() => this.options.exclusive(() => this.execute(body, sourceID))))
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const route = backend.providerRepairRoute({
      enabled: this.options.enabled(),
      method: request.method,
      hasRequestID: request.method === "GET" && url.searchParams.has("requestID"),
    })
    if (route.action === "disabled") return reply(route.body, route.status)
    if (route.action === "method") return new Response(route.text, { status: route.status, headers: { allow: route.allow } })
    try {
      const response = await this.dispatch(request, url, route.action === "get")
      return response
    } catch (error) {
      const known = error instanceof ProviderRepairError
      const plan = backend.providerRepairErrorReply({ known, code: known ? error.code : "", status: known ? error.status : 503 })
      return reply(plan.body, plan.status)
    }
  }
}
