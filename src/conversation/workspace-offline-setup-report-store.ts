import type { CheckRows } from "./workspace-check-ports"
import type { ConversationStore } from "../state"
import { sameWorkspaceCheckRequest, type WorkspaceCheckIntent } from "../workspace-check"
import {
  WORKSPACE_OFFLINE_SETUP_REPORT_LIMIT, workspaceOfflineSetupReportSHA256,
  parseWorkspaceOfflineSetupRecord, type WorkspaceOfflineSetupRecord, type WorkspaceOfflineSetupReport,
} from "../workspace-offline-setup-report"

const PREFIX = "workspaceOfflineSetupReport:"

export class WorkspaceOfflineSetupReportStore {
  constructor(private readonly storage: CheckRows, private readonly store: Pick<ConversationStore, "get">,
    private readonly admission: <T>(task: () => Promise<T>) => Promise<T>, private readonly getIntent: (id: string) => Promise<WorkspaceCheckIntent | undefined>) {}

  async retain(report: WorkspaceOfflineSetupReport, expected: WorkspaceCheckIntent, reportedAt: number, setupConfigCurrent: () => boolean): Promise<WorkspaceOfflineSetupRecord> {
    return this.admission(async () => {
      const [current, state] = await Promise.all([this.getIntent(expected.requestID), this.store.get()])
      if (!current || current.status !== "exported" || JSON.stringify(current) !== JSON.stringify(expected) ||
        JSON.stringify(state.workspaceRepository) !== JSON.stringify(expected.binding) ||
        !sameWorkspaceCheckRequest(current, report.receipt.request)) throw new WorkspaceOfflineSetupReportStoreError(409, "WORKSPACE_OFFLINE_SETUP_STALE")
      if (!setupConfigCurrent()) throw new WorkspaceOfflineSetupReportStoreError(409, "OFFLINE_SETUP_REPORT_CONFIG_ROTATED")
      const ack = { requestID: current.requestID, reportSHA256: workspaceOfflineSetupReportSHA256(report), reportedAt }
      const key = PREFIX + current.requestID
      const prior = await this.storage.get<unknown>(key)
      if (prior !== undefined) {
        const retained = parseWorkspaceOfflineSetupRecord(prior)
        if (retained.ack.reportSHA256 !== ack.reportSHA256) throw new WorkspaceOfflineSetupReportStoreError(409, "WORKSPACE_OFFLINE_SETUP_CONFLICT")
        return retained
      }
      const rows = await this.storage.list({ prefix: PREFIX, limit: WORKSPACE_OFFLINE_SETUP_REPORT_LIMIT + 1 })
      if (rows.size >= WORKSPACE_OFFLINE_SETUP_REPORT_LIMIT) throw new WorkspaceOfflineSetupReportStoreError(429, "WORKSPACE_OFFLINE_SETUP_LIMIT")
      const record = parseWorkspaceOfflineSetupRecord({ schemaVersion: 1, report, ack })
      await this.storage.put(key, record)
      return record
    })
  }

  async list(): Promise<WorkspaceOfflineSetupRecord[]> {
    const rows = await this.storage.list<unknown>({ prefix: PREFIX, limit: WORKSPACE_OFFLINE_SETUP_REPORT_LIMIT + 1 })
    if (rows.size > WORKSPACE_OFFLINE_SETUP_REPORT_LIMIT) throw new WorkspaceOfflineSetupReportStoreError(503, "WORKSPACE_OFFLINE_SETUP_STATE_UNAVAILABLE")
    return Array.from(rows, ([key, value]) => {
      const record = parseWorkspaceOfflineSetupRecord(value)
      if (key !== PREFIX + record.ack.requestID) throw new WorkspaceOfflineSetupReportStoreError(503, "WORKSPACE_OFFLINE_SETUP_STATE_UNAVAILABLE")
      return record
    })
  }

  async clear(): Promise<void> {
    const rows = await this.storage.list({ prefix: PREFIX, limit: WORKSPACE_OFFLINE_SETUP_REPORT_LIMIT + 1 })
    await Promise.all([...rows.keys()].map(key => this.storage.delete(key)))
  }
}

export class WorkspaceOfflineSetupReportStoreError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}
