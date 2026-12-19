import { readFile } from "node:fs/promises"
import { join } from "node:path"
import {
  getOfflineQemuIdentity,
} from "../vm/run"
import {
  prepareNativeWorkspaceWriterReservation,
} from "../../../scripts/native-workspace-writer"
import { collectNativeWriterMachine } from "../../../scripts/native-writer-collection"
import type { NativeWriterJob } from "../../../src/conversation/turn-native-writer"
import type { NativeWorkspaceWriterInput } from "../../../scripts/native-workspace-writer"

const [mode, directory, name] = Bun.argv.slice(2)
if (!directory || !name) throw new Error("Native writer runner needs a private directory and file name")
const path = (value: string) => join(directory, value)
const load = async <T>(value: string): Promise<T> => JSON.parse(await readFile(path(value), "utf8")) as T

type Input = { job: NativeWriterJob; snapshot: unknown }
type Bundle = Input & Pick<NativeWorkspaceWriterInput, "identity" | "reservation" | "owner">

if (mode === "machine-identity") {
  console.log(JSON.stringify(await getOfflineQemuIdentity("hvf")))
} else if (mode === "identify") {
  const input: Input = await load(name)
  const identity = await getOfflineQemuIdentity("hvf")
  const { reservation } = await prepareNativeWorkspaceWriterReservation({ request: input.job.request,
    snapshot: input.snapshot, identity, grant: { allowedPaths: input.job.paths },
    expectedRevision: input.job.inputRevision, candidateRevisionID: input.job.candidateRevision })
  console.log(JSON.stringify({ identity, reservation }))
} else if (mode === "execute" || mode === "recover") {
  const bundle: Bundle = await load(name)
  const input: NativeWorkspaceWriterInput = { request: bundle.job.request, snapshot: bundle.snapshot,
    identity: bundle.identity, grant: { allowedPaths: bundle.job.paths }, reservation: bundle.reservation, owner: bundle.owner }
  const collected = await collectNativeWriterMachine(directory, input, mode)
  const result = collected.result
  const proof = { ...collected.settlement.facts,
    ...(collected.settlement.status === "publish" ? { publication: collected.settlement.publication } :
      { failure: collected.settlement.failure, reason: collected.settlement.reason }) }
  console.log(JSON.stringify({ proof, resultStatus: result.status, commandOutcome: result.commandOutcome,
    startedAt: result.qemuStartedAt, stoppedAt: result.qemuFinishedAt,
    guestLog: Buffer.from(result.stderr, "base64").toString() }))
} else {
  throw new Error("Unknown native writer runner mode")
}
