import { dispatchedWorkspaceOperation } from "../../../src/conversation/workspace-file-tools"
import { DurableObject } from "cloudflare:workers"
import { OpenCodeHarness } from "agents/harness/opencode"
import { Lifecycle } from "agents/lifecycle"
import { OpenCodeWorkerd } from "@opencode/sdk/workerd"
import { ConversationMessagePipeline } from "../../../src/conversation/message-pipeline"
import { conversationTracing } from "../../../src/telemetry"
import { ConversationAdmissions } from "../../../src/conversation/admissions"
import { ConversationBudgetReservations } from "../../../src/conversation/budget-reservations"
import { ConversationSessions } from "../../../src/conversation/sessions"
import { ConversationUsage } from "../../../src/conversation/usage"
import { ConversationTurnExecution } from "../../../src/conversation/turn-execution"
import { ConversationJobs } from "../../../src/conversation/jobs"
import { ConversationDeliveryControls } from "../../../src/conversation/delivery-controls"
import { ConversationStore, type ConversationState } from "../../../src/state"
import type { HarnessSettings } from "../../../src/settings"
import type { Settings } from "../../../src/settings-do"
import { fixturePlugin, modelID, providerID } from "./provider"
import { createWorkspaceToolsPlugin } from "./workspace-tools"
import { ledgerWorkspaceFiles, workspaceFixturePlugin } from "./workspace-program"

type Bindings = { PRODUCT: DurableObjectNamespace<Product>; SETTINGS: DurableObjectNamespace<Settings>; WORKSPACE: DurableObjectNamespace }
const localFixture = "aboiteau-hybrid-product-message-v1"
const workspaceMessageKey = "aboiteau-product-workspace-L1-v1"
type DispatchedProductTurn = ConversationState & {
  sessionID: string
  turnID: string
  budgetReservation: NonNullable<ConversationState["budgetReservation"]> & { dispatched: true }
}
type ProductSettlementProof = {
  result: Awaited<ReturnType<OpenCodeHarness["wait"]>>
  state: DispatchedProductTurn
  reservationID: string
  terminal: NonNullable<ConversationState["usageTerminal"]>
  execution: NonNullable<ConversationState["usageExecution"]>
}

/** Local-only composition of the production message/accounting path over OpenCodeHarness. */
export class Product extends DurableObject<Bindings> {
  private readonly id = this.ctx.id.toString()
  private readonly workspaceMode = this.ctx.id.name === "product-workspace"
  private readonly workspace = this.env.WORKSPACE.getByName(this.id)
  private readonly harness: OpenCodeHarness
  private readonly store = new ConversationStore(this.ctx.storage)
  private readonly settingsPort = this.env.SETTINGS.getByName("global")
  private readonly budget = new ConversationBudgetReservations({
    conversationID: this.id,
    storage: this.ctx.storage,
    store: this.store,
    settings: () => this.settingsPort,
    jobs: () => ({ cancelQueuedAdmission: async () => {}, observe: async (at, payload) => this.jobs.schedule("turn:observe", at, payload) }),
    beforeDispatch: async () => {
      if (this.ctx.container) throw new Error("local product host must not own a task VM")
    },
  })
  private readonly usage = new ConversationUsage({
    conversationID: this.id,
    store: this.store,
    settings: this.settingsPort,
    withClient: fn => this.harness.use(client => fn(client)),
  })
  private readonly sessions = new ConversationSessions({
    store: this.store,
    upgrades: { hasPending: async () => false },
    prepare: async () => {
      await this.lifecycle.start()
      if (this.ctx.container) throw new Error("local product host must not own a task VM")
    },
    usage: this.usage,
    settings: async () => readHarnessSettings(await (await this.settingsPort.fetch("https://settings/get")).json()),
    withClient: fn => this.harness.use(client => fn(client)),
  })
  private readonly jobs = new ConversationJobs({
    onStart: async () => {}, turnObserve: async () => undefined, admissionRetry: async () => undefined,
    checkpointRetry: async () => undefined, recoveryWake: async () => undefined,
    legacyBootstrap: async () => undefined, leaseRenew: async () => undefined,
    onJobError: async () => undefined, onMemoryLimit: async () => {},
  })
  private readonly lifecycle: ReturnType<typeof Lifecycle.install>
  private admissions!: ConversationAdmissions
  private pipeline!: ConversationMessagePipeline
  private turnExecution!: ConversationTurnExecution
  private deliveryControls!: ConversationDeliveryControls
  private admissionTail: Promise<unknown> = Promise.resolve()

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env)
    this.harness = new OpenCodeHarness({
      opencode: ({ storage }) => OpenCodeWorkerd.create({
        storage,
        models: { fetch: false },
        fetch: async () => { throw new Error("external fetch refused") },
        config: { default_agent: "build", compaction: { background: false }, agents: { title: { disabled: true } } },
        plugins: this.plugins(),
      }),
      defaults: { model: { providerID, id: modelID }, agent: "build" },
    })
    this.lifecycle = Lifecycle.install(this).use(this.harness).use(this.jobs)
    this.admissions = new ConversationAdmissions({
      conversationID: this.id,
      storage: ctx.storage,
      store: this.store,
      budgetReservations: this.budget,
      session: this.sessions,
      verifyRevision: async () => { throw new Error("workspace revisions are outside this fixed fixture") },
      recovery: { active: () => false, pumping: () => false, pendingUpgrade: async () => false, pendingMaintenance: async () => false },
      jobs: () => this.jobs,
      prompt: (sessionID, text, operationID) => this.submit(sessionID, text, operationID),
      settings: async () => ({ streaming: false }),
      delivery: {
        event: async () => {}, postChunked: async () => {}, count: async () => {},
      },
      startStream: async () => {},
      waitUntil: promise => ctx.waitUntil(promise),
    })
    const withLock = <T>(task: () => Promise<T>): Promise<T> => {
      const run = this.admissionTail.then(task, task)
      this.admissionTail = run.then(() => undefined, () => undefined)
      return run
    }
    this.deliveryControls = new ConversationDeliveryControls({
      storage: ctx.storage,
      store: this.store,
      withLock,
      unavailable: async () => false,
      runtimeAvailable: () => false,
      admitting: () => this.admissions.active,
      queueLimit: 8,
      steer: async () => { throw new Error("steering is outside this fixed fixture") },
      interrupt: async () => { throw new Error("interrupt is outside this fixed fixture") },
      schedule: async () => { await this.jobs.schedule("admission:retry", Date.now()) },
      event: async () => {},
    })
    this.pipeline = new ConversationMessagePipeline({
      store: this.store,
      admissions: this.admissions,
      deliveryControls: this.deliveryControls,
      sessions: this.sessions,
      recovery: { providerRepairPending: async () => false, workspacePending: async () => false, upgradePending: async () => false },
      budget: {
        acquire: () => this.budget.acquire(),
        dispatch: (reservation, baseline) => this.budget.markDispatched(reservation, baseline),
      },
      prompt: (sessionID, text, operationID) => this.submit(sessionID, text, operationID),
      deliver: async () => {},
      count: async () => {},
      settings: async () => ({ streaming: false }),
      startStream: () => {},
    })
    this.turnExecution = new ConversationTurnExecution({
      conversationID: this.id,
      storage: ctx.storage,
      store: this.store,
      usage: this.usage,
      checkpoints: { capture: async () => false },
      controlPlane: { pendingForms: async () => [] },
      runtime: {
        openStream: async () => { throw new Error("native streams are outside this fixture") },
        withClient: fn => this.harness.use(client => fn(client)),
      },
      guards: { recovering: () => false, hasPendingUpgrade: async () => false },
      delivery: {
        event: async () => {}, toSlack: async () => {}, slack: async () => ({}), count: async () => {}, slackBotToken: () => undefined,
      },
      conversationKey: () => localFixture,
      jobs: () => this.jobs,
      tracing: conversationTracing,
      settings: async () => readHarnessSettings(await (await this.settingsPort.fetch("https://settings/get")).json()),
      releaseBudgetReservation: reservation => this.budget.release(reservation),
      waitUntil: promise => ctx.waitUntil(promise),
    })
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const path = this.routePath(url.pathname)
    if (request.method !== "POST" || !path) return new Response(null, { status: 404 })
    return this.dispatch(request, path)
  }

  async alarm(): Promise<void> { await this.lifecycle.alarm() }

  private plugins() {
    const countCall = () => this.bump("modelCalls", 2)
    if (this.workspaceMode) {
      return [
        workspaceFixturePlugin(countCall),
        createWorkspaceToolsPlugin({
          workspace: this.workspace,
          ledger: this.ctx.storage,
          operationID: async call => dispatchedWorkspaceOperation(await this.store.get(), call),
        }),
      ]
    }
    return [fixturePlugin(async () => {
      await this.bump("fixtureReads", 1)
      return `local-fixture:${localFixture}`
    }, async key => key === "alpha" ? "alpha-7" : "beta-11", countCall)]
  }

  private routePath(path: string): string | undefined {
    if (!this.workspaceMode) return path.startsWith("/workspace-fixture/") ? undefined : path
    return path.startsWith("/workspace-fixture/") ? `/${path.slice("/workspace-fixture/".length)}` : undefined
  }

  private async dispatch(request: Request, path: string): Promise<Response> {
    if (path === "/configure") return this.configure()
    if (path === "/inspect" && this.workspaceMode) return this.inspectWorkspace()
    if (path === "/message") return this.message(request)
    if (path === "/settle") return this.settle()
    return new Response(null, { status: 404 })
  }

  private async message(request: Request): Promise<Response> {
    await this.lifecycle.start()
    this.assertNoTaskVM()
    const input = parseMessageRequest(await request.json())
    if (input instanceof Response) return input
    const expectedKey = this.workspaceMode ? workspaceMessageKey : localFixture
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== expectedKey) {
      return Response.json({ error: "fixture key required" }, { status: 400 })
    }
    return this.pipeline.handle({ ...input, idempotencyKey: expectedKey })
  }

  private assertNoTaskVM(): void {
    if (this.ctx.container) throw new Error("local product host must not own a task VM")
  }

  private async submit(sessionID: string, text: string, operationID: string): Promise<void> {
    const receipt = await this.harness.submit(text, { session: sessionID, operationId: operationID })
    await this.ctx.storage.put("promptReceipt", receipt)
    if (!receipt.accepted || receipt.session !== sessionID || receipt.operationId !== operationID) {
      throw new Error("OpenCodeHarness receipt did not match the production session and reservation ID")
    }
  }

  private async configure(): Promise<Response> {
    const current = readHarnessSettings(await (await this.settingsPort.fetch("https://settings/get")).json())
    const response = await this.settingsPort.fetch("https://settings/put", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...current, model: `${providerID}/${modelID}`, dailyBudgetUSD: 5 }),
    })
    if (!response.ok) return new Response(await response.text(), { status: response.status })
    const settings = await response.json()
    const today = await settingsJSON(this.settingsPort, "/usage/today")
    const workspace = this.workspaceMode ? await this.initializeWorkspace() : undefined
    return Response.json({ ok: true, settings, today, ...(workspace ? { workspace } : {}) })
  }

  private async initializeWorkspace(): Promise<unknown> {
    const existing = await this.ctx.storage.get<string>("productWorkspaceInitialRevision")
    if (existing) return { revisionID: existing }
    const observed = await this.workspaceRequest("workspace-create", { files: ledgerWorkspaceFiles() })
    if (!isRecord(observed) || observed.status !== "committed" || typeof observed.revisionID !== "string") {
      throw new Error("Stow product fixture did not create its initial revision")
    }
    await this.ctx.storage.put("productWorkspaceInitialRevision", observed.revisionID)
    return { revisionID: observed.revisionID }
  }

  private async inspectWorkspace(): Promise<Response> {
    const head = await this.workspaceRequest("workspace-head", {})
    if (!isRecord(head) || typeof head.revisionID !== "string") return Response.json({ error: "workspace head is unreadable" }, { status: 503 })
    const snapshot = await this.workspaceRequest("workspace-read", { revisionID: head.revisionID })
    if (!isRecord(snapshot) || !Array.isArray(snapshot.files)) return Response.json({ error: "workspace tree is unreadable" }, { status: 503 })
    const effects = await this.workspaceEffects()
    return Response.json({ workspace: { revisionID: head.revisionID, files: snapshot.files, effects }, effects,
      today: await settingsJSON(this.settingsPort, "/usage/today"), fixtureReads: await this.ctx.storage.get<number>("fixtureReads") ?? 0,
      modelCalls: await this.ctx.storage.get<number>("modelCalls") ?? 0, nativeBinding: Boolean(this.ctx.container) })
  }

  private async workspaceEffects(): Promise<Array<Record<string, unknown>>> {
    const rows = await this.ctx.storage.list<unknown>({ prefix: "workspace-tool:v1:", limit: 32 })
    if (rows.size >= 32) throw new Error("workspace effect ledger exceeded its bounded fixture inventory")
    return [...rows.values()].map(workspaceEffect)
  }

  private async workspaceRequest(operation: string, payload: unknown): Promise<unknown> {
    const response = await this.workspace.fetch(new Request(`https://workspace/${operation}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
    }))
    if (!response.ok) throw new Error(`Stow ${operation} returned ${response.status}`)
    const result = await response.json()
    if (!isRecord(result) || !Object.hasOwn(result, "observed")) throw new Error(`Stow ${operation} returned unreadable data`)
    return result.observed
  }

  private async settle(): Promise<Response> {
    await this.lifecycle.start()
    this.assertNoTaskVM()
    const state = await this.dispatchedTurn()
    if (state instanceof Response) return state
    const result = await this.harness.wait(state.budgetReservation.reservationID, {
      session: state.sessionID,
      signal: AbortSignal.timeout(30_000),
    })
    if (!await this.turnExecution.pumpOnce()) {
      const messages = await this.harness.use(client => client.session.context({ sessionID: state.sessionID }))
      const afterPump = await this.store.get()
      throw new Error(`production observer did not settle fixture: ${JSON.stringify({ result, receipt: await this.ctx.storage.get("promptReceipt"), messages, turnRetry: afterPump.turnRetry, usageError: afterPump.usageError })}`)
    }
    const proof = await this.usageProof()
    return this.settledResponse({ result, state, reservationID: state.budgetReservation.reservationID, ...proof })
  }

  private async dispatchedTurn(): Promise<DispatchedProductTurn | Response> {
    const state = await this.store.get()
    if (!state.sessionID || !state.budgetReservation?.dispatched || !state.turnID) {
      return Response.json({ error: "no dispatched product turn" }, { status: 409 })
    }
    return { ...state, sessionID: state.sessionID, turnID: state.turnID,
      budgetReservation: { ...state.budgetReservation, dispatched: true } }
  }

  private async usageProof(): Promise<Pick<ProductSettlementProof, "terminal" | "execution">> {
    const state = await this.store.get()
    const terminal = state.usageTerminal
    const execution = state.usageExecution
    if (!terminal?.assistantMessageID || execution?.terminalOutcome !== "succeeded" || execution.terminalSeq <= terminal.seq) {
      throw new Error("real durable usage log did not confirm successful terminal execution")
    }
    return { terminal, execution }
  }

  private async settledResponse(input: ProductSettlementProof): Promise<Response> {
    const { result, state, reservationID, terminal, execution } = input
    const settings = await settingsJSON(this.settingsPort, "/usage/today")
    const retirement = (await this.usage.ledger(reservationID)).retirement
    const saved = await this.store.get()
    return Response.json({ result, reservationID, turnID: state.turnID, terminal, execution,
      conversationID: this.id, phase: saved.phase, settledTurn: state.turnID ? await this.store.getTurn(state.turnID) : null,
      turnCompletion: saved.turnCompletion, reservationAfterRelease: saved.budgetReservation ?? null, retirement,
      today: settings, settings, fixtureReads: await this.ctx.storage.get<number>("fixtureReads") ?? 0,
      modelCalls: await this.ctx.storage.get<number>("modelCalls") ?? 0,
      nativeBinding: Boolean(this.ctx.container) })
  }

  private async bump(key: string, limit: number): Promise<void> {
    const next = await this.ctx.storage.transaction(async tx => {
      const value = (await tx.get<number>(key) ?? 0) + 1
      await tx.put(key, value)
      return value
    })
    if (next > limit) throw new Error(`${key} exceeded fixed product fixture budget`)
  }
}

async function settingsJSON(settings: Pick<Settings, "fetch">, path: string): Promise<Record<string, unknown>> {
  const response = await settings.fetch(`https://settings${path}`)
  if (!response.ok) throw new Error(`Settings ${path} returned ${response.status}`)
  const result = await response.json()
  if (!isRecord(result)) throw new Error(`Settings ${path} returned unreadable data`)
  return result
}

export default {
  async fetch(request: Request, env: Bindings): Promise<Response> {
    const workspace = new URL(request.url).pathname.startsWith("/workspace-fixture/")
    const name = workspace ? "product-workspace" : "product-message"
    return env.PRODUCT.getByName(name).fetch(request)
  },
}

export { Settings } from "../../../src/settings-do"

function parseMessageRequest(value: unknown): { text: string; delivery?: "queue"; idempotencyKey?: string } | Response {
  if (!isRecord(value) || typeof value.text !== "string" || (value.delivery !== undefined && value.delivery !== "queue") ||
    (value.idempotencyKey !== undefined && typeof value.idempotencyKey !== "string")) {
    return Response.json({ error: "invalid fixed product message" }, { status: 400 })
  }
  return {
    text: value.text,
    ...(value.delivery === "queue" ? { delivery: "queue" as const } : {}),
    ...(typeof value.idempotencyKey === "string" ? { idempotencyKey: value.idempotencyKey } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readHarnessSettings(value: unknown): HarnessSettings {
  if (!hasSettingsFields(value)) throw new Error("Settings response is unreadable")
  const permissions = readPermissions(value.permissions)
  const onboarding = readOnboarding(value.onboarding)
  return {
    workspaceRepo: value.workspaceRepo,
    workspaceBranch: value.workspaceBranch,
    model: value.model,
    pollSeconds: value.pollSeconds,
    streaming: value.streaming,
    dailyBudgetUSD: value.dailyBudgetUSD,
    maxContainers: value.maxContainers,
    version: value.version,
    permissions,
    onboarding,
    ...(typeof value.updatedAt === "number" ? { updatedAt: value.updatedAt } : {}),
  }
}

function hasSettingsFields(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && hasSettingsStrings(value) && hasSettingsNumbers(value) &&
    typeof value.streaming === "boolean" && isRecord(value.permissions) && isRecord(value.onboarding)
}

function hasSettingsStrings(value: Record<string, unknown>): boolean {
  return typeof value.workspaceRepo === "string" && typeof value.workspaceBranch === "string" && typeof value.model === "string"
}

function hasSettingsNumbers(value: Record<string, unknown>): boolean {
  return typeof value.pollSeconds === "number" && typeof value.dailyBudgetUSD === "number" &&
    typeof value.maxContainers === "number" && typeof value.version === "number"
}

function readPermissions(value: Record<string, unknown>): HarnessSettings["permissions"] {
  if (!isStringArray(value.allow) || !isStringArray(value.ask) || !isStringArray(value.deny)) {
    throw new Error("Settings permission lists are unreadable")
  }
  return { allow: value.allow, ask: value.ask, deny: value.deny }
}

function readOnboarding(value: Record<string, unknown>): HarnessSettings["onboarding"] {
  return {
    ...(typeof value.opencodeConnectedAt === "number" ? { opencodeConnectedAt: value.opencodeConnectedAt } : {}),
    ...(typeof value.githubConnectedAt === "number" ? { githubConnectedAt: value.githubConnectedAt } : {}),
    ...(typeof value.githubLogin === "string" ? { githubLogin: value.githubLogin } : {}),
    ...(typeof value.completedAt === "number" ? { completedAt: value.completedAt } : {}),
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string")
}

function workspaceEffect(value: unknown): Record<string, unknown> {
  if (!hasWorkspaceEffectIdentity(value)) throw new Error("workspace effect ledger contains an unreadable record")
  const result = isRecord(value.result) ? value.result : undefined
  return { operationID: value.operationID, sessionID: value.sessionID, messageID: value.messageID,
    callID: value.callID, candidateID: value.candidateID, ...(result ? { result } : {}) }
}

function hasWorkspaceEffectIdentity(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value.operationID === "string" && typeof value.sessionID === "string" &&
    typeof value.messageID === "string" && typeof value.callID === "string" && typeof value.candidateID === "string"
}
