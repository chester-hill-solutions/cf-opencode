import { OpenCodeHarness } from "agents/harness/opencode"
import { OpenCodeWorkerd } from "@opencode/sdk/workerd"
import { Conversation } from "../../../src/conversation"
import { ConversationStore, type ConversationState } from "../../../src/state"
import type { Env } from "../../../src/env"
import { createWorkspaceToolsPlugin, dispatchedWorkspaceOperation } from "../../../src/conversation/workspace-file-tools"
import { expectedEditedText, expectedImportedText, repositoryImportFixturePlugin } from "./repository-import-program"
import { modelID, providerID } from "./provider"

type WorkspaceStub = { fetch(request: Request): Promise<Response> }
type FixtureEnv = Env & { WORKSPACE: WorkspaceStub }
type WorkspaceRecord = Record<string, unknown>

async function workspaceJSON(workspace: WorkspaceStub, path: string, body: Record<string, unknown> = {}): Promise<WorkspaceRecord> {
  const response = await workspace.fetch(new Request(`https://workspace/${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }))
  if (!response.ok) throw new Error(`fixture workspace request failed (${response.status})`)
  const value: unknown = await response.json()
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("fixture workspace response is malformed")
  const record = value as WorkspaceRecord
  const observed = record.observed
  if (typeof observed !== "object" || observed === null || Array.isArray(observed)) throw new Error("fixture workspace result is missing")
  return observed as WorkspaceRecord
}

function bytes(value: unknown): number[] {
  if (!Array.isArray(value) || value.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
    throw new Error("fixture workspace file bytes are malformed")
  }
  return value as number[]
}

async function captureWorkspace(storage: DurableObjectStorage, state: ConversationState, workspace: WorkspaceStub, ctx: DurableObjectState) {
  if (ctx.container) throw new Error("private repository fixture must not start a task VM")
  const owner = captureOwner(state)
  const head = await readWorkspaceHead(workspace)
  await verifyImportedSource(workspace, owner.importedRevision)
  await verifyPublishedEdit(storage, owner, head.revisionID)
  await verifyEditedSource(workspace, head.revisionID)
  await storage.put("repositoryImportCaptureProof", {
    schemaVersion: 1, bindingID: owner.bindingID, importedRevision: owner.importedRevision,
    finalRevision: head.revisionID, operationID: owner.operationID, turnID: owner.turnID,
  })
  return true
}

function captureOwner(state: ConversationState) {
  const identity = state.workspaceRepositoryImport
  const operationID = state.budgetReservation?.reservationID
  if (!identity || !operationID || !state.sessionID || !state.turnID) throw new Error("repository import turn is missing durable ownership")
  return { bindingID: identity.bindingID, importedRevision: identity.revisionID, operationID,
    sessionID: state.sessionID, turnID: state.turnID }
}

async function readWorkspaceHead(workspace: WorkspaceStub): Promise<{ revisionID: string }> {
  const head = await workspaceJSON(workspace, "workspace-head")
  if (typeof head.revisionID !== "string") throw new Error("workspace head is malformed")
  return { revisionID: head.revisionID }
}

async function readWorkspaceText(workspace: WorkspaceStub, revisionID: string): Promise<string> {
  const file = await workspaceJSON(workspace, "workspace-file", { revisionID, path: "README.md" })
  if (file.revisionID !== revisionID) throw new Error("workspace file read returned another revision")
  return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes((file.file as WorkspaceRecord | null)?.data)))
}

async function verifyImportedSource(workspace: WorkspaceStub, importedRevision: string): Promise<void> {
  if (await readWorkspaceText(workspace, importedRevision) !== expectedImportedText) {
    throw new Error("selected imported README content did not match the Git base")
  }
}

async function verifyPublishedEdit(storage: DurableObjectStorage, owner: ReturnType<typeof captureOwner>, revisionID: string): Promise<void> {
  if (revisionID === owner.importedRevision) throw new Error("CodeMode did not publish a child revision")
  const edits = await storage.list<WorkspaceRecord>({ prefix: "workspace-tool:v1:" })
  if (edits.size !== 1) throw new Error("fixture requires exactly one durable CodeMode edit intent")
  const intent = [...edits.values()][0]
  if (!intent || intent.operationID !== owner.operationID || intent.sessionID !== owner.sessionID ||
    intent.expectedRevision !== owner.importedRevision || intent.candidateID !== revisionID ||
    !isCommittedEdit(intent.result, owner.importedRevision, revisionID)) {
    throw new Error("CodeMode edit receipt does not prove the imported revision as its parent")
  }
}

async function verifyEditedSource(workspace: WorkspaceStub, revisionID: string): Promise<void> {
  if (await readWorkspaceText(workspace, revisionID) !== expectedEditedText) {
    throw new Error("CodeMode edit did not produce the expected README content")
  }
}

function isCommittedEdit(value: unknown, parentRevision: string, revisionID: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const result = value as WorkspaceRecord
  return result.status === "committed" && result.parentRevision === parentRevision && result.revisionID === revisionID
}

/** Real Conversation and scheduler with a deterministic embedded OpenCode provider. */
export class RepositoryImportConversation extends Conversation {
  private readonly fixtureStore: ConversationStore
  private readonly workspace: WorkspaceStub
  private readonly fixtureGeneration = crypto.randomUUID()

  constructor(ctx: DurableObjectState, env: FixtureEnv) {
    const store = new ConversationStore(ctx.storage)
    const workspace = env.WORKSPACE
    const provider = repositoryImportFixturePlugin(async () => {
      const count = (await ctx.storage.get<number>("repositoryImportModelCalls") ?? 0) + 1
      await ctx.storage.put("repositoryImportModelCalls", count)
    })
    const harness = new OpenCodeHarness({
      opencode: ({ storage }) => OpenCodeWorkerd.create({
        storage,
        models: { fetch: false },
        fetch: async () => { throw new Error("external fetch refused by local repository fixture") },
        config: { default_agent: "build", compaction: { background: false }, agents: { title: { disabled: true } } },
        plugins: [provider, createWorkspaceToolsPlugin({
          workspace,
          ledger: ctx.storage,
          readPaths: ["README.md"],
          writePaths: ["README.md"],
          operationID: async call => dispatchedWorkspaceOperation(await store.get(), call),
        })],
      }),
      defaults: { model: { providerID, id: modelID }, agent: "build" },
    })
    super(ctx, env, { harness, capture: state => captureWorkspace(ctx.storage, state, workspace, ctx) })
    this.fixtureStore = store
    this.workspace = workspace
  }

  override async fetch(request: Request): Promise<Response> {
    return await this.fixtureRoute(request) ?? super.fetch(request)
  }

  private async fixtureRoute(request: Request): Promise<Response | undefined> {
    const path = new URL(request.url).pathname
    return request.method === "GET" ? this.readFixtureRoute(path) : this.writeFixtureRoute(request, path)
  }

  private readFixtureRoute(path: string): Response | undefined {
    if (path === "/fixture/identity") return Response.json({ conversationID: this.ctx.id.toString(), generation: this.fixtureGeneration })
    if (path === "/fixture/status") return this.fixtureStatus()
    if (path === "/fixture/inspect") return this.inspectFixture()
    return undefined
  }

  private writeFixtureRoute(request: Request, path: string): Promise<Response> | Response | undefined {
    if (request.method !== "POST") return undefined
    if (path === "/fixture/restart") return this.restartFixture()
    if (path === "/fixture/configure") return this.configureFixture()
    return undefined
  }

  private restartFixture(): Response {
    const generation = this.fixtureGeneration
    this.ctx.waitUntil(new Promise(resolve => setTimeout(resolve, 100)).then(() => {
      this.ctx.abort("Local private repository import qualification: restart Conversation")
    }))
    return Response.json({ scheduled: true, generation })
  }

  private async fixtureStatus(): Promise<Response> {
    const state = await this.fixtureStore.get()
    return Response.json({ phase: state.phase, workspaceRepository: state.workspaceRepository ?? null,
      workspaceRepositoryImport: state.workspaceRepositoryImport ?? null,
      modelCalls: await this.ctx.storage.get<number>("repositoryImportModelCalls") ?? 0 })
  }

  private async configureFixture(): Promise<Response> {
    const settings = this.env.SETTINGS.getByName("global")
    const current = await settings.fetch("https://settings/get")
    if (!current.ok) return new Response(null, { status: 503 })
    const value: unknown = await current.json()
    if (typeof value !== "object" || value === null || Array.isArray(value)) return new Response(null, { status: 503 })
    const saved = await settings.fetch("https://settings/put", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...value, model: `${providerID}/${modelID}`, dailyBudgetUSD: 5 }),
    })
    return new Response(await saved.text(), { status: saved.status, headers: { "content-type": "application/json" } })
  }

  private async inspectFixture(): Promise<Response> {
    const state = await this.fixtureStore.get()
    const proof = await this.ctx.storage.get<WorkspaceRecord>("repositoryImportCaptureProof")
    const workspace = await workspaceJSON(this.workspace, "workspace-head").catch(() => undefined)
    return Response.json({
      conversationID: this.ctx.id.toString(),
      modelCalls: await this.ctx.storage.get<number>("repositoryImportModelCalls") ?? 0,
      phase: state.phase,
      sessionID: state.sessionID ?? null,
      turnID: state.turnID ?? null,
      workspaceRepository: state.workspaceRepository ?? null,
      workspaceRepositoryImport: state.workspaceRepositoryImport ?? null,
      captureProof: proof ?? null,
      workspaceHead: workspace?.revisionID ?? null,
      nativeBinding: Boolean(this.ctx.container),
    })
  }
}

export { Settings } from "../../../src/settings-do"
