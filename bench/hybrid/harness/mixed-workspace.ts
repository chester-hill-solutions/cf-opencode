import { Buffer } from "node:buffer"
import { verifyWorkspaceCheckSnapshot, type WorkspaceCheckSnapshot } from "../../../src/workspace-check-snapshot"
import { StowWorkspaceCheckSource } from "../../../src/stow-workspace-check-source"
import type { EmbeddedNativeChecks, NativeCheckPublication, TurnNativeChecks } from "../../../src/conversation/turn-native-check"
import type { WorkspaceCheckTurnOwner } from "../../../src/conversation/workspace-checks"
import type { ConversationState, ConversationStore } from "../../../src/state"
import { CHECK_UUID } from "../../../src/workspace-check-dispatch"
import { codeModeToolResult, scriptedFixturePlugin } from "./provider"
import { editWorkspaceCode, expectedLedgerFiles } from "./workspace-fixture"
import { nativeCheckTools } from "../../../src/conversation/native-check-tools"
import type { OperatorNativeCheckGrant } from "../../../src/conversation/native-check-grants"

interface File { path: string; mode: number; data: number[] }
interface Revision { revisionID: string; parentRevision: string | null; files: File[]; checkSHA256?: string }
type Post = (name: string, body: unknown) => Promise<unknown>
type Publication = NativeCheckPublication & { publishedRevision: string }
type Root = { revisionID: string; snapshot: WorkspaceCheckSnapshot }
type ModelGate = { status: "blocked" | "interrupted"; attempt: number; generationID: string; inputRevision: string; input: string }
type MixedModelState = { generationID?: string; generations: number; attempts: number; responses: number; interruptedAttempts: number; gate?: ModelGate }
type MixedModelController = { plugin: ReturnType<typeof scriptedFixturePlugin>; activate(): Promise<MixedModelState> }

function emptyModelState(): MixedModelState { return { generations: 0, attempts: 0, responses: 0, interruptedAttempts: 0 } }

async function activateModel(storage: DurableObjectStorage, generationID: string) {
  return storage.transaction(async tx => {
    const state = await tx.get<MixedModelState>("mixed:model") ?? emptyModelState()
    if (state.generationID !== generationID) {
      if (state.gate?.status === "blocked") {
        state.gate.status = "interrupted"
        state.interruptedAttempts++
      }
      state.generationID = generationID
      state.generations++
      await tx.put("mixed:model", state)
    }
    return state
  })
}

async function beginModelAttempt(storage: DurableObjectStorage, generationID: string) {
  await activateModel(storage, generationID)
  return storage.transaction(async tx => {
    const state = await tx.get<MixedModelState>("mixed:model") ?? emptyModelState()
    state.attempts++
    if (state.attempts > 8) throw new Error("Mixed fixture exceeded its model attempt bound")
    await tx.put("mixed:model", state)
    return state.attempts
  })
}

async function recordModelResponse(storage: DurableObjectStorage) {
  await storage.transaction(async tx => {
    const state = await tx.get<MixedModelState>("mixed:model") ?? emptyModelState()
    state.responses++
    await tx.put("mixed:model", state)
  })
}

async function markInterrupted(storage: DurableObjectStorage, generationID: string) {
  await storage.transaction(async tx => {
    const state = await tx.get<MixedModelState>("mixed:model") ?? emptyModelState()
    if (state.gate?.status === "blocked" && state.gate.generationID === generationID) {
      state.gate.status = "interrupted"
      state.interruptedAttempts++
      await tx.put("mixed:model", state)
    }
  })
}

async function blockBeforeContinuation(inputArgs: {
  storage: DurableObjectStorage
  generationID: string
  attempt: number | undefined
  prompt: Parameters<typeof codeModeToolResult>[0]
  signal?: AbortSignal
}) {
  const { storage, generationID, attempt, prompt, signal } = inputArgs
  if (attempt !== 2) return
  const input = codeModeToolResult(prompt)
  if (!input) throw new Error("Restart fixture expected the original edit receipt")
  const parsed: unknown = JSON.parse(input)
  const inputRevision = requiredID(parsed, "inputRevision")
  await storage.transaction(async tx => {
    const state = await tx.get<MixedModelState>("mixed:model") ?? emptyModelState()
    state.gate = { status: "blocked", attempt, generationID, inputRevision, input }
    await tx.put("mixed:model", state)
  })
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      await markInterrupted(storage, generationID)
      throw new Error("CodeMode continuation interrupted by the local harness restart rehearsal")
    }
    const state = await storage.get<MixedModelState>("mixed:model")
    if (state?.generationID !== generationID) throw new Error("CodeMode continuation interrupted by ConversationFixture eviction")
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  throw new Error("Harness eviction did not interrupt the gated CodeMode continuation")
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}
function validFile(value: unknown): value is File {
  return record(value) && typeof value.path === "string" && typeof value.mode === "number" && Array.isArray(value.data) &&
    value.data.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)
}
function parsedRevision(value: unknown, id: string): Revision {
  if (!record(value) || value.revisionID !== id || !(value.parentRevision === null || typeof value.parentRevision === "string") ||
    !Array.isArray(value.files) || !value.files.every(validFile)) throw new Error("Invalid named Stow revision")
  return { revisionID: id, parentRevision: value.parentRevision, files: value.files,
    ...(typeof value.checkSHA256 === "string" ? { checkSHA256: value.checkSHA256 } : {}) }
}
function requiredID(value: unknown, key: string) {
  if (!record(value) || typeof value[key] !== "string" || !CHECK_UUID.test(value[key])) throw new Error("Missing " + key)
  return value[key]
}

export class MixedWorkspace {
  private port?: TurnNativeChecks
  readonly native: EmbeddedNativeChecks

  constructor(private storage: DurableObjectStorage, private store: ConversationStore, private post: Post, private model: MixedModelController) {
    const source = new StowWorkspaceCheckSource({
      head: () => this.currentID(),
      read: async id => {
        const revision = await this.read(id)
        return { ...revision, files: revision.files.map(file => ({ path: file.path, mode: file.mode, data: Uint8Array.from(file.data) })) }
      },
      base: async () => {
        const root = await this.storage.get<Root>("mixed:root")
        if (!root) throw new Error("Workspace is not imported")
        return root
      },
    })
    this.native = { source, connect: port => { this.port = port }, publish: proof => this.publish(proof) }
  }

  private currentID() { return this.post("workspace-head", {}).then(head => requiredID(head, "revisionID")) }
  private read(id: string) { return this.post("workspace-read", { revisionID: id }).then(value => parsedRevision(value, id)) }

  async configure(request: Request) {
    const body: unknown = await request.json()
    if (!record(body)) throw new Error("Missing Git base")
    const verified = await verifyWorkspaceCheckSnapshot(body.baseSnapshot, { regularFilesOnly: true })
    if (verified.commit !== verified.workspaceRepository.baseCommit) throw new Error("Git base is not bound")
    const existing = await this.storage.get<Root>("mixed:root")
    if (existing) throw new Error("Mixed fixture already initialized")
    const imported = await this.post("workspace-create", { files: verified.files.map(file => ({
      path: file.path, executable: file.mode === "100755", data: [...Buffer.from(file.contentBase64, "base64")],
    })) })
    const initialRevision = requiredID(imported, "revisionID")
    if (!record(imported) || imported.status !== "committed") throw new Error("Git base was not imported")
    const snapshot = JSON.parse(verified.canonicalJSON) as WorkspaceCheckSnapshot
    await this.storage.put("mixed:root", { revisionID: initialRevision, snapshot })
    const { repository, baseBranch, workingBranch, bindingID } = verified.workspaceRepository
    await this.store.selectWorkspaceRepository({ repository, baseBranch, workingBranch }, bindingID)
    if (!await this.store.acknowledgeWorkspaceRepository(verified.workspaceRepository)) throw new Error("Git import binding was refused")
    await this.native.source.snapshot(initialRevision, verified.workspaceRepository)
    return Response.json({ initialRevision, bindingID: verified.workspaceRepository.bindingID })
  }

  private async publish(proof: NativeCheckPublication) {
    const result = await this.post("workspace-publish-check", proof)
    if (!record(result)) throw new Error("No native publication result")
    if (result.status === "committed" && result.revisionID === proof.requestID && result.parentRevision === proof.inputRevision) {
      const revision = await this.read(proof.requestID)
      if (revision.checkSHA256 !== proof.completionSHA256) throw new Error("Published check digest changed")
      await this.storage.put("mixed:publication", { ...proof, publishedRevision: proof.requestID })
      return { status: "committed" as const, revisionID: proof.requestID }
    }
    if (result.candidateRevision !== proof.requestID) throw new Error("Unexpected native publication identity")
    if (result.status === "queued") return { status: "publication_queued" as const, candidateRevision: proof.requestID }
    return { status: result.status === "conflict" ? "conflict" as const : "unknown" as const, candidateRevision: proof.requestID }
  }

  async capture(state: ConversationState) {
    const proof = await this.storage.get<Publication>("mixed:publication")
    if (!proof) return false
    const owner = await this.storage.get<WorkspaceCheckTurnOwner>("workspaceCheckOwner:" + proof.requestID)
    if (!owner || owner.operationID !== state.budgetReservation?.reservationID || owner.turnID !== state.turnID) return false
    const head = await this.read(await this.currentID())
    return head.revisionID === proof.publishedRevision && head.parentRevision === owner.revisionID && head.checkSHA256 === proof.completionSHA256
  }

  async inspect() {
    const model = await this.model.activate()
    const workspace = await this.read(await this.currentID())
    const checkRequests = [...(await this.storage.list<unknown>({ prefix: "workspaceCheck:", limit: 2 })).keys()]
      .map(key => key.slice("workspaceCheck:".length))
    const grants = [...(await this.storage.list<OperatorNativeCheckGrant>({ prefix: "operatorNativeCheckGrant:", limit: 2 })).values()]
    return { workspace, checkRequests, grants, state: await this.store.get(), publication: await this.storage.get<Publication>("mixed:publication") ?? null,
      nativeToolError: await this.storage.get<string>("mixed:tool-error") ?? null, model }
  }

  toolPlugin() {
    return nativeCheckTools(() => {
      if (!this.port) throw new Error("Native checks unavailable")
      return this.port
    }, error => this.storage.put("mixed:tool-error", error instanceof Error ? error.message : String(error)))
  }
}

export function mixedModelPlugin(storage: DurableObjectStorage, restartEnabled: boolean, generationID: string): MixedModelController {
  const start = editWorkspaceCode + (restartEnabled ? `return JSON.stringify({inputRevision:revisionID});` : `return await tools.native_check_start({revisionID});`)
  const plugin = scriptedFixturePlugin(() => beginModelAttempt(storage, generationID), start, undefined, {
    continuation: value => {
    const result = JSON.parse(value)
    if (result.publishedRevision) return undefined
    const jobID = restartEnabled
      ? `JSON.parse(await tools.native_check_start({revisionID:${JSON.stringify(requiredID(result, "inputRevision"))}})).requestID`
      : JSON.stringify(requiredID(result, "requestID"))
    const files = expectedLedgerFiles()
    return `
      const requestID = ${jobID};
      const job = JSON.parse(await tools.native_check_result({requestID}));
      if (job.status !== "published") throw new Error("Native result: " + JSON.stringify(job));
      const revisionID = job.publishedRevision;
      const source = JSON.parse(await tools.workspace_read_file({revisionID,path:"src/index.ts"}));
      const test = JSON.parse(await tools.workspace_read_file({revisionID,path:"test/ledger-bom-crlf.test.ts"}));
      return JSON.stringify({requestID:job.requestID,inputRevision:job.inputRevision,publishedRevision:revisionID,
        nativeOutcome:job.nativeOutcome,sourceVerified:source.text === ${JSON.stringify(files["src/index.ts"])},
        testVerified:test.text === ${JSON.stringify(files["test/ledger-bom-crlf.test.ts"])}});
    `
    },
    async beforeResponse(attempt, prompt, signal) {
      const result = codeModeToolResult(prompt)
      if (result?.startsWith("Error:")) await storage.put("mixed:tool-error", result.slice(0, 1024))
      if (restartEnabled) await blockBeforeContinuation({ storage, generationID, attempt, prompt, signal })
    },
    response: () => recordModelResponse(storage),
  })
  return { plugin, activate: () => activateModel(storage, generationID) }
}
