import type { ConversationState } from "../../../src/state"
import { StowNativeWriterHost, type StowNativeWriterOptions } from "../../../src/conversation/stow-native-writer"
import type { NativeWriterJob } from "../../../src/conversation/turn-native-writer"
import { fixtureFiles } from "../../comparison/fixtures"
import { lightMarker } from "./writer-fixture"

type Options = StowNativeWriterOptions & {
  head(): Promise<string>
  readRevision(id: string): Promise<unknown>
  continueAfterRevoke: boolean
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function matchesSource(source: unknown) {
  if (!record(source) || source.mode !== 0o644 || !Array.isArray(source.data)) return false
  const expected = new TextEncoder().encode(fixtureFiles.ledger["src/index.ts"] + lightMarker)
  return source.data.length === expected.length && source.data.every((byte, i) => byte === expected[i])
}
function owns(job: NativeWriterJob, state: ConversationState) {
  return job.owner.turnID === state.turnID && job.owner.operationID === state.budgetReservation?.reservationID
}

export class NativeWriterFixture extends StowNativeWriterHost {
  constructor(private readonly fixture: Options) {
    super({ ...fixture, onToolError: error => fixture.storage.put("publicWriter:tool-error", error instanceof Error ? error.message : String(error)) })
  }

  queued() { return this.listJobs(2) }

  override async claim(id: string, identity: unknown, collectorID: unknown, nonce: unknown) {
    const response = await super.claim(id, identity, collectorID, nonce)
    if (!response.claimed) {
      const [row] = (await this.queued()).values()
      if (row?.status === "settled") await this.fixture.storage.put("publicWriter:continue", true)
    }
    return response
  }

  async capture(state: ConversationState): Promise<boolean> {
    const rows = await this.queued()
    const [row] = rows.values()
    if (!row || rows.size !== 1 || row.status !== "settled" || !owns(row.job, state)) return false
    const current = await this.fixture.head()
    if (row.result?.status === "discarded") return this.discardedHead(current, row.job.inputRevision)
    if (row.result?.status !== "published" || current !== row.job.candidateRevision) return false
    const head = await this.fixture.snapshot(current, row.job.binding)
    return head.tree.length > 0
  }

  private async discardedHead(head: string, input: string) {
    if (!this.fixture.continueAfterRevoke) return head === input
    const revision = await this.fixture.readRevision(head)
    if (!record(revision) || revision.parentRevision !== input || !Array.isArray(revision.files)) return false
    const files = new Map(revision.files.filter(record).map(file => [file.path, file]))
    return matchesSource(files.get("src/index.ts")) && files.has("src/cli.ts") && !files.has("payload.bin")
  }
}
