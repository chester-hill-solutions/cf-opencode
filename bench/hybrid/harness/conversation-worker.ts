import { dispatchedWorkspaceOperation } from "../../../src/conversation/workspace-file-tools"
import { OpenCodeHarness } from "agents/harness/opencode"
import { OpenCodeWorkerd } from "@opencode/sdk/workerd"
import { Conversation } from "../../../src/conversation"
import { ConversationStore, type ConversationState } from "../../../src/state"
import type { Env } from "../../../src/env"
import { modelID, providerID } from "./provider"
import { expectedLedgerFiles, ledgerWorkspaceFiles } from "./workspace-fixture"
import { workspaceFixturePlugin } from "./workspace-program"
import { createWorkspaceToolsPlugin } from "./workspace-tools"
import { mixedModelPlugin, MixedWorkspace } from "./mixed-workspace"
import { captureWriterTurn, writerProgram } from "./writer-program"
import { publicWriterProgram } from "./public-writer-program"
import { NativeWriterFixture } from "./native-writer-fixture"

type WorkspaceStub = { fetch(request: Request): Promise<Response> }
type FixtureEnv = Omit<Env, "CONVERSATION"> & {
  CONVERSATION: DurableObjectNamespace<ConversationFixture>
  WORKSPACE: DurableObjectNamespace<WorkspaceStub>
  HYBRID_RESTART_HARNESS?: string
  CHECK_COLLECTOR_ID?: string
  PUBLIC_WRITER_MACHINE_HASH?: string
}
type WorkspaceFile = { path: string; data: number[]; mode: number }
type WorkspaceEffect = {
  operationID: string
  sessionID: string
  messageID: string
  callID: string
  candidateID: string
  result?: Record<string, unknown>
}

const conversationName = "product-conversation"
const captureFaultName = "product-conversation-capture-fault"
const publicWriterName = "product-public-writer"
const publicWriterRevokeName = "product-public-writer-revoke"
const publicWriterLostReservationName = "product-public-writer-lost-reservation"

function publicWriterFixtureFor(ctx: DurableObjectState, env: FixtureEnv, store: ConversationStore, workspace: WorkspaceStub) {
  const inFlightName = "product-public-writer-revoke-inflight"
  const matches = (name: string) => ctx.id.equals(env.CONVERSATION.idFromName(name))
  const continueAfterWriterRevoke = matches(inFlightName) || matches(publicWriterLostReservationName)
  const loseReservationAck = matches(publicWriterLostReservationName)
  if (![publicWriterName, publicWriterRevokeName, inFlightName, publicWriterLostReservationName].some(matches)) return { continueAfterWriterRevoke }
  const model = mixedModelPlugin(ctx.storage, false, crypto.randomUUID())
  const publicWriterWorkspace = new MixedWorkspace(ctx.storage, store, (name, body) => workspaceRequest(workspace, name, body), model)
  let reservationAckLost = false
  const post = async (name: string, body: Record<string, unknown>) => {
    const observed = await workspaceRequest(workspace, name, body)
    if (loseReservationAck && name === "workspace-cancel-unissued-native-writer") {
      await ctx.storage.put("publicWriter:cancelUnissued", observed)
    }
    if (loseReservationAck && !reservationAckLost && name === "workspace-try-native-writer") {
      reservationAckLost = true
      await ctx.storage.put("publicWriter:lostReservation", observed)
      throw new Error("fixture dropped the Stow native-writer reservation reply")
    }
    return observed
  }
  const publicWriter = new NativeWriterFixture({ storage: ctx.storage,
      collectorID: env.CHECK_COLLECTOR_ID ?? "",
      machineIdentityHash: env.PUBLIC_WRITER_MACHINE_HASH ?? "",
      snapshot: (revisionID, binding) => publicWriterWorkspace.native.source.snapshot(revisionID, binding),
      head: async () => {
        const value = await workspaceRequest(workspace, "workspace-head", {})
        if (!isRecord(value) || typeof value.revisionID !== "string") throw new Error("Public writer Stow head is unreadable")
        return value.revisionID
      },
      readRevision: revisionID => workspaceRequest(workspace, "workspace-read", { revisionID }),
      continueAfterRevoke: continueAfterWriterRevoke,
      post })
  return { publicWriter, publicWriterWorkspace, continueAfterWriterRevoke }
}

/** The real Conversation with a local, embedded OpenCode host selected by this server. */
export class ConversationFixture extends Conversation {
  private readonly workspace: WorkspaceStub
  private readonly fixtureStore: ConversationStore
  private readonly mixed?: MixedWorkspace
  private readonly writerEnabled: boolean
  private readonly publicWriterWorkspace?: MixedWorkspace
  private readonly publicWriter?: NativeWriterFixture

  constructor(ctx: DurableObjectState, env: FixtureEnv) {
    const workspace = env.WORKSPACE.getByName(ctx.id.toString())
    const store = new ConversationStore(ctx.storage)
    const mixedEnabled = ctx.id.equals(env.CONVERSATION.idFromName("product-mixed"))
    const writerEnabled = ctx.id.equals(env.CONVERSATION.idFromName("product-writer"))
    const mixedModel = mixedEnabled ? mixedModelPlugin(ctx.storage, env.HYBRID_RESTART_HARNESS === "1", crypto.randomUUID()) : undefined
    const mixed = mixedModel
      ? new MixedWorkspace(ctx.storage, store, (name, body) => workspaceRequest(workspace, name, body), mixedModel) : undefined
    const { publicWriter, publicWriterWorkspace, continueAfterWriterRevoke } = publicWriterFixtureFor(ctx, env, store, workspace)
    const provider = publicWriter ? publicWriterProgram(ctx.storage, continueAfterWriterRevoke) : writerEnabled ? writerProgram(ctx.storage) : mixedModel ? mixedModel.plugin
      : workspaceFixturePlugin(() => bump(ctx.storage, "conversationModelCalls", 2))
    const harness = new OpenCodeHarness({
      opencode: ({ storage }) => OpenCodeWorkerd.create({
        storage,
        models: { fetch: false },
        fetch: async () => { throw new Error("external fetch refused") },
        config: { default_agent: "build", compaction: { background: false }, agents: { title: { disabled: true } } },
        plugins: [
          provider,
          createWorkspaceToolsPlugin({
            workspace,
            ledger: ctx.storage,
            operationID: async call => dispatchedWorkspaceOperation(await store.get(), call),
            ...(publicWriter ? { readPaths: ["src/index.ts", "src/cli.ts"], writePaths: ["src/index.ts", "src/cli.ts", "payload.bin"] } : {}),
          }),
          ...(mixed ? [mixed.toolPlugin()] : []),
          ...(publicWriter ? [publicWriter.tools()] : []),
        ],
      }),
      defaults: { model: { providerID, id: modelID }, agent: "build" },
    })
    super(ctx, env, { harness, capture: state => publicWriter ? publicWriter.capture(state) : writerEnabled ? captureWriterTurn(ctx.storage, state)
      : mixed ? mixed.capture(state) : captureWorkspace(ctx.storage, state, workspace),
      nativeChecks: publicWriterWorkspace && publicWriter ? { ...publicWriterWorkspace.native, writer: publicWriter } : mixed?.native })
    this.workspace = workspace
    this.fixtureStore = store
    this.mixed = mixed
    this.writerEnabled = writerEnabled
    this.publicWriterWorkspace = publicWriterWorkspace
    this.publicWriter = publicWriter
  }

  override async fetch(request: Request): Promise<Response> {
    return await this.fixtureRoute(request) ?? super.fetch(request)
  }

  private async fixtureRoute(request: Request): Promise<Response | undefined> {
    const path = new URL(request.url).pathname
    const actor = await this.fixtureActorRoute(request, path)
    if (actor) return actor
    if (path.startsWith("/fixture/mixed")) return this.mixedFixtureRoute(request, path)
    return this.fixtureGeneralRoute(request, path)
  }

  private fixtureActorRoute(request: Request, path: string): Promise<Response | undefined> | undefined {
    if (this.writerEnabled && path === "/fixture/writer") return this.writerFixture(request)
    if (this.publicWriter && path === "/fixture/public-writer") return this.publicWriterFixture(request)
    return undefined
  }

  private async fixtureGeneralRoute(request: Request, path: string): Promise<Response | undefined> {
    if (request.method === "GET" && path === "/fixture/inspect") return this.inspectFixture()
    if (request.method !== "POST") return undefined
    if (path === "/fixture/configure") return this.configureWorkspace(false)
    if (path === "/fixture/configure-fault") return this.configureWorkspace(true)
    if (path !== "/fixture/release-capture") return undefined
    await this.ctx.storage.delete("conversationFixtureCaptureBlocked")
    return Response.json({ ok: true })
  }

  private async writerFixture(request: Request) {
    if (request.method === "GET") return Response.json({ queued: await this.ctx.storage.get("writer:queued") ?? null,
      state: await this.fixtureStore.get(), effects: await readWorkspaceEffects(this.ctx.storage),
      modelCalls: await this.ctx.storage.get("writer:modelCalls") ?? 0, nativeBinding: Boolean(this.ctx.container) })
    if (request.method === "POST" && await this.ctx.storage.get("writer:queued")) {
      const revision = (await currentWorkspace(this.workspace)).revisionID
      await this.ctx.storage.put("writer:continue", revision)
      return Response.json({ revision })
    }
    return new Response(null, { status: 409 })
  }

  private async publicWriterFixture(request: Request): Promise<Response> {
    if (!this.publicWriter || !this.publicWriterWorkspace) return new Response(null, { status: 404 })
    if (request.method === "GET") return this.publicWriterInspect(request)
    if (request.method !== "POST") return new Response(null, { status: 405 })
    return this.publicWriterAction(request)
  }

  private async publicWriterInspect(request: Request): Promise<Response> {
    const writer = this.publicWriter
    if (!writer) return new Response(null, { status: 404 })
    const started = await this.ctx.storage.get("publicWriter:started") ?? null
    const rows = await writer.queued()
    const requestID = new URL(request.url).searchParams.get("requestID")
    const input = requestID ? await writer.input(requestID) : undefined
    const state = await this.fixtureStore.get()
    const grant = state.turnID ? await this.ctx.storage.get(`operatorNativeCheckGrant:${state.turnID}`) : null
    return Response.json({ started, jobs: [...rows.values()], ...(input ? { input } : {}), state,
      grant, effects: await readWorkspaceEffects(this.ctx.storage),
      modelCalls: await this.ctx.storage.get<number>("publicWriter:modelCalls") ?? 0,
      lostReservation: await this.ctx.storage.get("publicWriter:lostReservation") ?? null,
      cancelUnissued: await this.ctx.storage.get("publicWriter:cancelUnissued") ?? null,
      toolError: await this.ctx.storage.get("publicWriter:tool-error") ?? null, nativeBinding: Boolean(this.ctx.container) })
  }

  private async publicWriterAction(request: Request): Promise<Response> {
    if (!this.publicWriterWorkspace) return new Response(null, { status: 404 })
    const body: unknown = await request.json().catch(() => undefined)
    if (!isRecord(body)) return new Response(null, { status: 400 })
    if (body.action === "configure") return this.publicWriterWorkspace.configure(new Request(request.url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body.value),
    }))
    if (body.action === "continue") {
      await this.ctx.storage.put("publicWriter:continue", true)
      return Response.json({ continued: true })
    }
    if (body.action === "claim") return this.publicWriterClaim(body)
    if (body.action === "proof") return this.publicWriterProof(body)
    return new Response(null, { status: 400 })
  }

  private async publicWriterClaim(body: Record<string, unknown>): Promise<Response> {
    const writer = this.publicWriter
    if (!writer) return new Response(null, { status: 404 })
    if (typeof body.requestID !== "string") return new Response(null, { status: 400 })
    try {
      return Response.json(await writer.claim(body.requestID, body.identity, body.collectorID, body.claimNonce))
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : "claim refused" }, { status: 409 })
    }
  }

  private async publicWriterProof(body: Record<string, unknown>): Promise<Response> {
    const writer = this.publicWriter
    if (!writer) return new Response(null, { status: 404 })
    if (typeof body.requestID !== "string" || typeof body.claimNonce !== "string") return new Response(null, { status: 400 })
    await writer.submitProof(body.requestID, body.claimNonce, body.proof)
    await this.ctx.storage.put("publicWriter:continue", true)
    return Response.json({ stored: true })
  }

  private async mixedFixtureRoute(request: Request, path: string): Promise<Response | undefined> {
    if (!this.mixed) return undefined
    if (path === "/fixture/mixed") return this.mixedFixture(request, this.mixed)
    if (path === "/fixture/mixed/restart" && request.method === "POST" && this.env.HYBRID_RESTART_HARNESS === "1") {
      const { model } = await this.mixed.inspect()
      if (model.gate?.status !== "blocked" || model.generations !== 1) return new Response(null, { status: 409 })
      this.ctx.waitUntil(new Promise(resolve => setTimeout(resolve, 100)).then(() => {
        this.ctx.abort("Local hybrid qualification: restart the active harness")
      }))
      return Response.json({ scheduled: true, generation: model.generationID })
    }
    return new Response(null, { status: 404 })
  }

  private async mixedFixture(request: Request, mixed: MixedWorkspace) {
    if (request.method === "POST") return mixed.configure(request)
    if (request.method !== "GET") return new Response(null, { status: 405 })
    const inspected = await mixed.inspect()
    return Response.json({ ...inspected, effects: await readWorkspaceEffects(this.ctx.storage),
      modelCalls: inspected.model.responses, modelAttempts: inspected.model.attempts,
      modelResponses: inspected.model.responses, interruptedAttempts: inspected.model.interruptedAttempts,
      harnessGeneration: inspected.model.generationID, nativeBinding: Boolean(this.ctx.container) })
  }


  private async configureWorkspace(blockCapture: boolean): Promise<Response> {
    if (blockCapture) await this.ctx.storage.put("conversationFixtureCaptureBlocked", true)
    const existing = await this.ctx.storage.get<string>("conversationFixtureInitialRevision")
    if (existing) return Response.json({ ok: true, initialRevision: existing })
    const initialized = await workspaceRequest(this.workspace, "workspace-create", { files: ledgerWorkspaceFiles() })
    if (!isRecord(initialized) || initialized.status !== "committed" || typeof initialized.revisionID !== "string") {
      throw new Error("Conversation workspace fixture could not create the initial revision")
    }
    await this.ctx.storage.put("conversationFixtureInitialRevision", initialized.revisionID)
    return Response.json({ ok: true, initialRevision: initialized.revisionID })
  }

  private async inspectFixture(): Promise<Response> {
    const workspace = await currentWorkspace(this.workspace)
    const effects = await readWorkspaceEffects(this.ctx.storage)
    const state = await this.fixtureStore.get()
    const usage = await this.env.SETTINGS.getByName("global").fetch("https://settings/usage/today")
    if (!usage.ok) throw new Error(`Settings today returned ${usage.status}`)
    return Response.json({ workspace: { ...workspace, effects }, effects, today: await usage.json(),
      modelCalls: await this.ctx.storage.get<number>("conversationModelCalls") ?? 0,
      captureProof: await this.ctx.storage.get("conversationFixtureCaptureProof") ?? null,
      captureError: await this.ctx.storage.get("conversationFixtureCaptureError") ?? null,
      captureBlocked: await this.ctx.storage.get<boolean>("conversationFixtureCaptureBlocked") ?? false,
      phase: state.phase ?? "idle", nativeBinding: Boolean(this.ctx.container) })
  }
}

export { Settings } from "../../../src/settings-do"

export default {
  async fetch(request: Request, env: FixtureEnv): Promise<Response> {
    return routeRequest(request, env)
  },
}

async function routeRequest(request: Request, env: FixtureEnv): Promise<Response> {
  const path = new URL(request.url).pathname
  if (path.startsWith("/mixed/")) return routeMixed(request, env, path)
  if (request.method === "POST" && path === "/configure") return configure(env)
  const fault = await routeCaptureFault(request, env, path)
  if (fault) return fault
  const conversation = env.CONVERSATION.getByName(conversationName)
  return request.method === "GET" && path === "/inspect"
    ? conversation.fetch("https://conversation/fixture/inspect")
    : conversation.fetch(request)
}

async function routeMixed(request: Request, env: FixtureEnv, path: string) {
  const stub = env.CONVERSATION.getByName("product-mixed")
  if (path === "/mixed/inspect" && request.method === "GET") return stub.fetch("https://conversation/fixture/mixed")
  if (path === "/mixed/restart" && request.method === "POST") {
    return stub.fetch("https://conversation/fixture/mixed/restart", { method: "POST" })
  }
  if (path !== "/mixed/configure" || request.method !== "POST") return new Response(null, { status: 404 })
  await configureModel(env)
  return stub.fetch(new Request("https://conversation/fixture/mixed", request))
}

async function routeCaptureFault(
  request: Request,
  env: FixtureEnv,
  path: string,
): Promise<Response | undefined> {
  if (request.method === "POST" && path === "/fault/configure") return configure(env, true)
  if (!path.startsWith("/fault/")) return undefined
  const conversation = env.CONVERSATION.getByName(captureFaultName)
  if (request.method === "POST" && path === "/fault/release-capture") {
    return conversation.fetch("https://conversation/fixture/release-capture", { method: "POST" })
  }
  if (request.method === "GET" && path === "/fault/inspect") {
    return conversation.fetch("https://conversation/fixture/inspect")
  }
  const url = new URL(request.url)
  url.pathname = path.slice("/fault".length)
  return conversation.fetch(new Request(url, request))
}

async function configureModel(env: FixtureEnv) {
  const settings = env.SETTINGS.getByName("global")
  const current = await settings.fetch("https://settings/get")
  if (!current.ok) throw new Error(`Settings get returned ${current.status}`)
  const value = await current.json()
  if (!isRecord(value)) throw new Error("Settings response is unreadable")
  const saved = await settings.fetch("https://settings/put", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...value, model: `${providerID}/${modelID}`, dailyBudgetUSD: 5 }),
  })
  if (!saved.ok) throw new Error(`Settings put returned ${saved.status}`)
  return saved.json()
}

async function configure(env: FixtureEnv, fault = false): Promise<Response> {
  const saved = await configureModel(env)
  const settings = env.SETTINGS.getByName("global")
  const name = fault ? captureFaultName : conversationName
  const setupPath = fault ? "/fixture/configure-fault" : "/fixture/configure"
  const initial = await env.CONVERSATION.getByName(name).fetch(`https://conversation${setupPath}`, { method: "POST" })
  if (!initial.ok) throw new Error(`Conversation fixture configure returned ${initial.status}`)
  const result = await initial.json()
  const today = await settings.fetch("https://settings/usage/today")
  if (!today.ok) throw new Error(`Settings today returned ${today.status}`)
  return Response.json({ ok: true, settings: saved, today: await today.json(), workspace: result })
}

async function captureWorkspace(
  storage: DurableObjectStorage,
  state: ConversationState,
  workspace: WorkspaceStub,
): Promise<boolean> {
  await storage.put("conversationFixtureCaptureStarted", true)
  if (await storage.get<boolean>("conversationFixtureCaptureBlocked")) return false
  try {
    return await verifyAndRecordCapture(storage, state, workspace)
  } catch (error) {
    await storage.put("conversationFixtureCaptureError", error instanceof Error ? error.message : String(error))
    throw error
  }
}

async function verifyAndRecordCapture(
  storage: DurableObjectStorage,
  state: ConversationState,
  workspace: WorkspaceStub,
): Promise<boolean> {
  if (!state.turnID) throw new Error("Conversation capture has no settled turn identity")
  const operationID = state.budgetReservation?.reservationID
  if (!operationID) throw new Error("Conversation capture has no stable reservation operation id")
  const initialRevision = await storage.get<string>("conversationFixtureInitialRevision")
  if (!initialRevision) throw new Error("Conversation capture has no initial workspace revision")
  const snapshot = await currentWorkspace(workspace)
  const effects = await readWorkspaceEffects(storage)
  verifyWorkspaceCapture(snapshot, effects, initialRevision, operationID)
  await storage.put("conversationFixtureCaptureProof", { revisionID: snapshot.revisionID, operationID })
  return true
}

function verifyWorkspaceCapture(
  snapshot: { revisionID: string; files: WorkspaceFile[] },
  effects: WorkspaceEffect[],
  initialRevision: string,
  operationID: string,
): void {
  verifySingleEffect(effects, operationID, snapshot.revisionID, initialRevision)
  verifyCapturedFiles(snapshot.files)
}

function verifySingleEffect(
  effects: WorkspaceEffect[], operationID: string, revisionID: string, parentRevision: string,
): void {
  if (effects.length !== 1) throw new Error("Conversation capture requires exactly one workspace tool effect")
  const effect = effects[0]
  const result = effect?.result
  if (effect?.operationID !== operationID || result?.status !== "committed" ||
    result.revisionID !== revisionID || result.parentRevision !== parentRevision) {
    throw new Error("Conversation capture could not prove the dispatched workspace effect")
  }
}

function verifyCapturedFiles(files: WorkspaceFile[]): void {
  const expected = expectedLedgerFiles()
  if (files.length !== Object.keys(expected).length) throw new Error("Conversation capture workspace file count changed")
  for (const file of files) {
    const text = expected[file.path]
    if (text === undefined || file.mode !== 0o644 || !sameBytes(file.data, text)) {
      throw new Error(`Conversation capture could not verify ${file.path}`)
    }
  }
}

async function currentWorkspace(workspace: WorkspaceStub): Promise<{ revisionID: string; files: WorkspaceFile[] }> {
  const head = await workspaceRequest(workspace, "workspace-head", {})
  if (!isRecord(head) || typeof head.revisionID !== "string") throw new Error("Stow workspace head is unreadable")
  const snapshot = await workspaceRequest(workspace, "workspace-read", { revisionID: head.revisionID })
  if (!isRecord(snapshot) || !Array.isArray(snapshot.files) || !snapshot.files.every(isWorkspaceFile)) {
    throw new Error("Stow workspace revision is unreadable")
  }
  return { revisionID: head.revisionID, files: snapshot.files }
}

async function readWorkspaceEffects(storage: DurableObjectStorage): Promise<WorkspaceEffect[]> {
  const rows = await storage.list<unknown>({ prefix: "workspace-tool:v1:", limit: 16 })
  if (rows.size >= 16) throw new Error("Conversation workspace effect ledger exceeded its fixture bound")
  return [...rows.values()].map(workspaceEffect)
}

function workspaceEffect(value: unknown): WorkspaceEffect {
  if (!isRecord(value) || typeof value.operationID !== "string" || typeof value.sessionID !== "string" ||
    typeof value.messageID !== "string" || typeof value.callID !== "string" || typeof value.candidateID !== "string") {
    throw new Error("Conversation workspace effect is malformed")
  }
  return { operationID: value.operationID, sessionID: value.sessionID, messageID: value.messageID,
    callID: value.callID, candidateID: value.candidateID, ...(isRecord(value.result) ? { result: value.result } : {}) }
}

async function workspaceRequest(workspace: WorkspaceStub, operation: string, payload: unknown): Promise<unknown> {
  const response = await workspace.fetch(new Request(`https://workspace/${operation}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  }))
  if (!response.ok) throw new Error(`Stow ${operation} returned ${response.status}`)
  const value = await response.json()
  if (!isRecord(value) || !Object.hasOwn(value, "observed")) throw new Error(`Stow ${operation} response is unreadable`)
  return value.observed
}

async function bump(storage: DurableObjectStorage, key: string, limit: number): Promise<void> {
  const count = await storage.transaction(async tx => {
    const next = (await tx.get<number>(key) ?? 0) + 1
    await tx.put(key, next)
    return next
  })
  if (count > limit) throw new Error(`${key} exceeded its fixed fixture budget`)
}

function sameBytes(data: number[], text: string): boolean {
  const expected = new TextEncoder().encode(text)
  return data.length === expected.length && data.every((byte, index) => byte === expected[index])
}

function isWorkspaceFile(value: unknown): value is WorkspaceFile {
  return isRecord(value) && typeof value.path === "string" && Array.isArray(value.data) &&
    value.data.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255) && typeof value.mode === "number"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
