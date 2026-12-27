import { createHash } from "node:crypto"
import { workspaceProjectSetupReportStoreBackend as backend } from "../blood/api-workspace-project-setup-report-store"
import type { CheckRows } from "./workspace-check-ports"
import type { ConversationStore } from "../state"
import { WorkspaceCheckValidationError, type WorkspaceCheckIntent } from "../workspace-check"
import { WorkspaceRepositoryValidationError } from "../workspace-repository"
import type { WorkspaceOfflineSetupReportAck } from "../workspace-offline-setup-report"
import { workspaceProjectSetupReportSHA256, type WorkspaceProjectSetupReport } from "../workspace-project-setup-report"

const CONSTANTS = backend.workspaceProjectSetupReportStoreConstants()
const prefix = CONSTANTS.prefix
const limit = CONSTANTS.limit

export interface WorkspaceProjectSetupRecord { schemaVersion: 2; report: WorkspaceProjectSetupReport; ack: WorkspaceOfflineSetupReportAck }

export class WorkspaceProjectSetupIntakeError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")

function raise(error: string): never {
  if (error === "Workspace check metadata is invalid or unsupported.") throw new WorkspaceCheckValidationError()
  if (error === "Workspace repository metadata is invalid or unsupported.") throw new WorkspaceRepositoryValidationError()
  throw new Error(error)
}

function parseRecord(value: unknown): WorkspaceProjectSetupRecord {
  const probe = backend.workspaceProjectSetupReportStoreRecordProbe(value)
  if (probe.kind === "unavailable") throw new WorkspaceProjectSetupIntakeError(probe.status, probe.code)
  if (probe.kind === "error") raise(probe.message)
  const approvalSHA256 = sha256(probe.approvalCanonical)
  const reportSHA256 = sha256(JSON.stringify(JSON.parse(probe.reportCanonical)))
  const finalized = backend.workspaceProjectSetupReportStoreRecordFinalize<WorkspaceProjectSetupRecord>({
    value, approvalSHA256, reportSHA256,
  })
  if (finalized.kind === "unavailable") throw new WorkspaceProjectSetupIntakeError(finalized.status, finalized.code)
  if (finalized.kind === "error") raise(finalized.message)
  return finalized.record
}

export class WorkspaceProjectSetupReportStore {
  constructor(private readonly options: {
    storage: CheckRows; store: Pick<ConversationStore, "get">
    admission<T>(task: () => Promise<T>): Promise<T>; getIntent(id: string): Promise<WorkspaceCheckIntent | undefined>
  }) {}

  async retain(report: WorkspaceProjectSetupReport, expected: WorkspaceCheckIntent, stillApproved: () => boolean): Promise<WorkspaceOfflineSetupReportAck> {
    const { storage, store, admission, getIntent } = this.options
    return admission(async () => {
      const [intent, state] = await Promise.all([getIntent(expected.requestID), store.get()])
      const gate = backend.workspaceProjectSetupReportStoreRetainGate({
        intent: intent ?? null, expected: expected ?? null, report: report ?? null,
        stateRepository: state.workspaceRepository ?? null,
      })
      if (gate.throwMessage) raise(gate.throwMessage)
      if (!gate.ok) throw new WorkspaceProjectSetupIntakeError(gate.status, gate.code)
      if (!stillApproved()) throw new WorkspaceProjectSetupIntakeError(409, "PROJECT_SETUP_APPROVAL_CHANGED")
      const reportSHA256 = workspaceProjectSetupReportSHA256(report)
      const acknowledged = backend.workspaceProjectSetupReportStoreAck({
        requestID: (intent as WorkspaceCheckIntent).requestID, reportSHA256, reportedAt: Date.now(),
      })
      const key = acknowledged.key, prior = await storage.get(key)
      if (prior !== undefined) return this.replay(prior, acknowledged.ack)
      const rows = await storage.list({ prefix, limit: limit + 1 })
      const capacity = backend.workspaceProjectSetupReportStoreRetainCapacity({ size: rows.size })
      if (!capacity.ok) throw new WorkspaceProjectSetupIntakeError(capacity.status, capacity.code)
      const record = backend.workspaceProjectSetupReportStoreRecord<WorkspaceProjectSetupRecord>({ report, ack: acknowledged.ack })
      await storage.put(key, record)
      return acknowledged.ack
    })
  }

  private replay(value: unknown, attempt: WorkspaceOfflineSetupReportAck): WorkspaceOfflineSetupReportAck {
    const record = parseRecord(value)
    const gate = backend.workspaceProjectSetupReportStoreReplayGate({ stored: record, attempt })
    if (!gate.ok) throw new WorkspaceProjectSetupIntakeError(gate.status, gate.code)
    return record.ack
  }

  async list(): Promise<WorkspaceProjectSetupRecord[]> {
    const rows = await this.options.storage.list({ prefix, limit: limit + 1 })
    const capacity = backend.workspaceProjectSetupReportStoreListCapacity({ size: rows.size })
    if (!capacity.ok) throw new WorkspaceProjectSetupIntakeError(capacity.status, capacity.code)
    return Array.from(rows, ([key, value]) => {
      const record = parseRecord(value)
      const gate = backend.workspaceProjectSetupReportStoreKeyGate({ key, requestID: record.ack.requestID })
      if (!gate.ok) throw new WorkspaceProjectSetupIntakeError(gate.status, gate.code)
      return record
    })
  }

  async clear(): Promise<void> {
    const rows = await this.options.storage.list({ prefix })
    const plan = backend.workspaceProjectSetupReportStoreClearPlan([...rows.keys()])
    await Promise.all(plan.keys.map(key => this.options.storage.delete(key)))
  }
}
