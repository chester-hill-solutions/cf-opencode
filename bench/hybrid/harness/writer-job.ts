// Private qualification operator. Each invocation is a fresh process.
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { durableCreate } from "../../../scripts/workspace-check-docker"
import { assertNativeWorkspaceWriterIntent, prepareNativeWorkspaceWriterReservation, runNativeWorkspaceWriterCheck, verifyNativeWorkspaceWriterResult } from "../../../scripts/native-workspace-writer"
import { StowWorkspaceCheckSource, type StowCheckRevision } from "../../../src/stow-workspace-check-source"
import { parseWorkspaceCheckRequest } from "../../../src/workspace-check"
import { verifyWorkspaceCheckSnapshot, type WorkspaceCheckSnapshot } from "../../../src/workspace-check-snapshot"
import { getOfflineQemuIdentity, type OfflineQemuIdentity, type VMCheckResult } from "../vm/run"

const allowed = ["payload.bin", "src/cli.ts", "src/index.ts"]
const [mode, directory] = Bun.argv.slice(2)
function read(name: string) { return readFile(join(directory, name), "utf8").then(text => JSON.parse(text)) }
function save(name: string, value: unknown) { return durableCreate(directory, join(directory, name), JSON.stringify(value)) }

type WireRevision = Omit<StowCheckRevision, "files"> & { files: Array<{ path: string; mode: number; data: number[] }> }
type Reservation = { jobID: string; expectedRevision: string; candidateRevisionID: string; intentSHA256: string }
type Owner = Reservation & { kind: string; fence: number }
async function prepare() {
  const { imported, root, seed }: { imported: WorkspaceCheckSnapshot; root: WireRevision; seed: WireRevision } = await read("source.json")
  const revisions = new Map([root, seed].map(row => [row.revisionID, row]))
  const source = new StowWorkspaceCheckSource({ head: async () => seed.revisionID, base: async () => ({ snapshot: imported, revisionID: root.revisionID }),
    read: async id => {
      const row = revisions.get(id)
      if (!row) throw new Error("Unknown Stow input revision")
      return { ...row, files: row.files.map(file => ({ path: file.path, mode: file.mode, data: Uint8Array.from(file.data) })) }
    } })
  const snapshot = await source.snapshot(seed.revisionID, imported.workspaceRepository)
  const checked = await verifyWorkspaceCheckSnapshot(snapshot)
  const identity = await getOfflineQemuIdentity("hvf")
  const request = parseWorkspaceCheckRequest({ requestID: randomUUID(), expectedBindingID: imported.workspaceRepository.bindingID,
    commitOID: checked.commit, argv: ["bun", "test"], imageID: identity.imageID, timeoutMs: 60000 })
  const candidateRevisionID = randomUUID()
  const { reservation } = await prepareNativeWorkspaceWriterReservation({ expectedRevision: seed.revisionID,
    candidateRevisionID, request, snapshot, identity, grant: { allowedPaths: allowed } })
  await save("job.json", { reservation, identity, request, snapshot, grant: { allowedPaths: allowed } })
  return reservation
}

async function runOrRecover() {
  const { reservation, identity, request: raw, snapshot, grant }: { reservation: Reservation; identity: OfflineQemuIdentity; request: unknown; snapshot: WorkspaceCheckSnapshot; grant: { allowedPaths: string[] } } = await read("job.json")
  const request = parseWorkspaceCheckRequest(raw)
  const owner: Owner = await read("owner.json")
  const writerInput = { reservation, identity, request, snapshot, grant, owner }
  await assertWriterInput(writerInput)
  if (mode === "execute") {
    // Exclusive creation fences concurrent collectors and refuses a second launch after any unknown outcome.
    await save("dispatched.json", { jobID: owner.jobID, fence: owner.fence })
    const result = await runNativeWorkspaceWriterCheck(writerInput)
    await save("machine-result.json", result)
    return { jobID: owner.jobID, resultSaved: true }
  }
  if (mode !== "recover") throw new Error("Unknown writer command")
  const dispatch = await read("dispatched.json")
  if (dispatch.fence !== owner.fence || dispatch.jobID !== owner.jobID) throw new Error("Dispatch marker changed")
  const result: VMCheckResult = await read("machine-result.json")
  const settlement = await verifyNativeWorkspaceWriterResult({ ...writerInput, result })
  if (settlement.status === "failed") return { ...settlement.facts, reason: settlement.reason, failure: settlement.failure }
  return { ...settlement.facts, publication: settlement.publication, changesSHA256: settlement.changesSHA256 }
}

const assertWriterInput = assertNativeWorkspaceWriterIntent

if (import.meta.main) console.log(JSON.stringify(mode === "prepare" ? await prepare() : await runOrRecover()))
