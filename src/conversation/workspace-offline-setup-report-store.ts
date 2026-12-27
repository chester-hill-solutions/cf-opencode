import type { CheckRows } from "./workspace-check-ports"
import type { ConversationStore } from "../state"
import { WorkspaceCheckValidationError, type WorkspaceCheckIntent } from "../workspace-check"
import {
  workspaceOfflineSetupReportSHA256,
  parseWorkspaceOfflineSetupRecord, type WorkspaceOfflineSetupRecord, type WorkspaceOfflineSetupReport,
} from "../workspace-offline-setup-report"
import { workspaceOfflineSetupReportStoreBackend as backend } from "../blood/api-workspace-offline-setup-report-store"

const CONSTANTS = backend.workspaceOfflineSetupReportStoreConstants()
const PREFIX = CONSTANTS.prefix
const SCAN_LIMIT = CONSTANTS.scanLimit

export class WorkspaceOfflineSetupReportStore {
  constructor(private readonly storage: CheckRows, private readonly store: Pick<ConversationStore, "get">,
    private readonly admission: <T>(task: () => Promise<T>) => Promise<T>, private readonly getIntent: (id: string) => Promise<WorkspaceCheckIntent | undefined>) {}

  async retain(report: WorkspaceOfflineSetupReport, expected: WorkspaceCheckIntent, reportedAt: number, setupConfigCurrent: () => boolean): Promise<WorkspaceOfflineSetupRecord> {
    return this.admission(async () => {
      const [current, state] = await Promise.all([this.getIntent(expected.requestID), this.store.get()])
      const gate = backend.workspaceOfflineSetupReportStoreRetainGate({
        report, expected, current: current ?? null, workspaceRepository: state.workspaceRepository,
      })
      if (!gate.ok) {
        if (gate.kind === "invalid") throw new WorkspaceCheckValidationError()
        throw new WorkspaceOfflineSetupReportStoreError(gate.status, gate.code)
      }
      const config = backend.workspaceOfflineSetupReportStoreConfigGate({ configCurrent: setupConfigCurrent() })
      if (!config.ok) throw new WorkspaceOfflineSetupReportStoreError(config.status, config.code)
      const reportSHA256 = workspaceOfflineSetupReportSHA256(report)
      const plan = backend.workspaceOfflineSetupReportStoreRetainPlan({ requestID: gate.requestID, reportedAt, reportSHA256 })
      const prior = await this.storage.get<unknown>(plan.key)
      if (prior !== undefined) {
        const retained = parseWorkspaceOfflineSetupRecord(prior)
        const replay = backend.workspaceOfflineSetupReportStoreReplayPlan({ ack: retained.ack, reportSHA256 })
        if (replay.action === "invalid") throw new Error(replay.code)
        if (replay.action === "conflict") throw new WorkspaceOfflineSetupReportStoreError(replay.status, replay.code)
        return retained
      }
      const rows = await this.storage.list({ prefix: PREFIX, limit: SCAN_LIMIT })
      const capacity = backend.workspaceOfflineSetupReportStoreRetainCapacity({ rowCount: rows.size })
      if (!capacity.ok) throw new WorkspaceOfflineSetupReportStoreError(capacity.status, capacity.code)
      const record = parseWorkspaceOfflineSetupRecord({ schemaVersion: 1, report, ack: plan.ack })
      const save = backend.workspaceOfflineSetupReportStoreSavePlan({ ack: record.ack })
      if (save.action === "invalid") throw new Error(save.code)
      await this.storage.put(save.key, record)
      return record
    })
  }

  async list(): Promise<WorkspaceOfflineSetupRecord[]> {
    const rows = await this.storage.list<unknown>({ prefix: PREFIX, limit: SCAN_LIMIT })
    const gate = backend.workspaceOfflineSetupReportStoreListGate({ rowCount: rows.size })
    if (!gate.ok) throw new WorkspaceOfflineSetupReportStoreError(gate.status, gate.code)
    return Array.from(rows, ([key, value]) => {
      const record = parseWorkspaceOfflineSetupRecord(value)
      const row = backend.workspaceOfflineSetupReportStoreListRow({ key, ack: record.ack })
      if (!row.ok) throw new WorkspaceOfflineSetupReportStoreError(row.status, row.code)
      return record
    })
  }

  async clear(): Promise<void> {
    const rows = await this.storage.list({ prefix: PREFIX, limit: SCAN_LIMIT })
    const plan = backend.workspaceOfflineSetupReportStoreClearPlan({ keys: [...rows.keys()] })
    await Promise.all(plan.keys.map(key => this.storage.delete(key)))
  }
}

export class WorkspaceOfflineSetupReportStoreError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}
