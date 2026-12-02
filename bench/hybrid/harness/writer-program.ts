import { codeModeToolResult, scriptedFixturePlugin } from "./provider"
import { fixtureFiles } from "../../comparison/fixtures"
import type { ConversationState } from "../../../src/state"

import { lightMarker, nativeMarker } from "./writer-fixture"

const firstProgram = `
  const head = JSON.parse(await tools.workspace_head({}));
  const file = JSON.parse(await tools.workspace_read_file({revisionID:head.revisionID,path:"src/index.ts"}));
  const receipt = JSON.parse(await tools.workspace_edit_files({expectedRevision:head.revisionID,edits:[
    {path:"src/index.ts",text:file.text + ${JSON.stringify(lightMarker)}}
  ]}));
  if (receipt.status !== "queued") throw new Error("Expected a queued editor");
  return JSON.stringify({candidateRevision:receipt.candidateRevision,parentRevision:head.revisionID,readOriginal:file.text === ${JSON.stringify(fixtureFiles.ledger["src/index.ts"])}});
`

type Queued = { candidateRevision: string; parentRevision: string; readOriginal: boolean }
const id = /^[0-9a-f-]{36}$/
function parsedQueued(text: string | undefined): Queued {
  const result = JSON.parse(text ?? "null")
  if (!result || !id.test(result.candidateRevision) || !id.test(result.parentRevision) || result.readOriginal !== true) {
    throw new Error("Concurrent editor did not read the committed input and queue a candidate")
  }
  return result
}

function continuation(text: string) {
  if (JSON.parse(text).finalRevision) return undefined
  const queued = parsedQueued(text)
  return `
    const original = JSON.parse(await tools.workspace_edit_result({candidateRevision:${JSON.stringify(queued.candidateRevision)}}));
    if (original.status === "committed") {
      const file = JSON.parse(await tools.workspace_read_file({revisionID:original.revisionID,path:"src/index.ts"}));
      if (file.executable || file.text !== ${JSON.stringify(fixtureFiles.ledger["src/index.ts"] + lightMarker)}) throw new Error("Unpublished native changes escaped");
      return JSON.stringify({originalCandidate:original.revisionID,finalRevision:original.revisionID});
    }
    if (original.status !== "conflict") throw new Error("Original editor lost its conflict receipt");
    const head = JSON.parse(await tools.workspace_head({}));
    if (head.revisionID !== original.headRevision) throw new Error("Expected the completed native revision");
    const file = JSON.parse(await tools.workspace_read_file({revisionID:head.revisionID,path:"src/index.ts"}));
    if (!file.executable || !file.text.endsWith(${JSON.stringify(nativeMarker)})) throw new Error("Native changes are missing");
    const edit = JSON.parse(await tools.workspace_edit_files({expectedRevision:head.revisionID,edits:[
      {path:"src/index.ts",text:file.text + ${JSON.stringify(lightMarker)}}
    ]}));
    if (edit.status !== "committed") throw new Error("Reconciled editor did not commit");
    return JSON.stringify({originalCandidate:original.candidateRevision,nativeRevision:head.revisionID,finalRevision:edit.revisionID});
  `
}

export function writerProgram(storage: DurableObjectStorage) {
  return scriptedFixturePlugin(() => storage.transaction(async tx => {
    const n = (await tx.get<number>("writer:modelCalls") ?? 0) + 1
    if (n > 3) throw new Error("Concurrent editor exceeded the fixed model budget")
    await tx.put("writer:modelCalls", n)
    return n
  }), firstProgram, undefined, { continuation, async beforeResponse(attempt, prompt, signal) {
    if (attempt !== 2) return
    await storage.put("writer:queued", { ...parsedQueued(codeModeToolResult(prompt)), observedAt: Date.now() })
    const deadline = Date.now() + 75_000
    while (!await storage.get("writer:continue")) {
      signal?.throwIfAborted()
      if (Date.now() > deadline) throw new Error("Native publication was not observed within the fixture wait")
      await new Promise(resolve => setTimeout(resolve, 200))
    }
  } })
}

type WriterEffect = {operationID: string; sessionID: string; candidateID: string; result?: {
  status: string; parentRevision: string; headRevision?: string; revisionID?: string
}}

export async function captureWriterTurn(storage: DurableObjectStorage, state: ConversationState) {
  const queued = await storage.get<Queued>("writer:queued")
  const released = await storage.get<string>("writer:continue")
  const effects = await storage.list<WriterEffect>({ prefix: "workspace-tool:v1:", limit: 3 })
  if (!queued || !released || !state.budgetReservation) return false
  const operationID = state.budgetReservation.reservationID
  const owned = [...effects.values()].filter(effect => effect.sessionID === state.sessionID && effect.operationID === operationID)
  return owned.length === effects.size && capturedEffects(owned, queued, released)
}

function capturedEffects(owned: WriterEffect[], queued: Queued, released: string) {
  const conflict = owned.find(effect => effect.candidateID === queued.candidateRevision)?.result
  if (owned.length === 1) return committedOnBase(conflict, released, queued.parentRevision)
  if (owned.length !== 2) return false
  const committed = owned.find(effect => effect.result?.status === "committed")
  if (!committed || !committedOnBase(committed.result, committed.candidateID, released)) return false
  return conflict?.status === "conflict" && conflict.parentRevision === queued.parentRevision && conflict.headRevision === released
}

function committedOnBase(result: WriterEffect["result"], revision: string, parent: string) {
  return result?.status === "committed" && result.revisionID === revision && result.parentRevision === parent
}
