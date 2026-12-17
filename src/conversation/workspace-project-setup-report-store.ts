import type { CheckRows } from "./workspace-check-ports"
import type { ConversationStore } from "../state"
import type { WorkspaceCheckIntent } from "../workspace-check"
import { parseWorkspaceOfflineSetupReportAck, type WorkspaceOfflineSetupReportAck } from "../workspace-offline-setup-report"
import { parseWorkspaceProjectSetupReport, workspaceProjectSetupReportSHA256, type WorkspaceProjectSetupReport } from "../workspace-project-setup-report"
import { matchesProjectSetupIntent } from "./workspace-project-setup-source"

const prefix = "workspaceProjectSetupReport:"
const limit = 10

export interface WorkspaceProjectSetupRecord { schemaVersion: 2; report: WorkspaceProjectSetupReport; ack: WorkspaceOfflineSetupReportAck }

export class WorkspaceProjectSetupIntakeError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

function unavailable(): never { throw new WorkspaceProjectSetupIntakeError(503, "PROJECT_SETUP_REPORT_STATE_UNAVAILABLE") }

function parseRecord(value: unknown): WorkspaceProjectSetupRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return unavailable()
  const entry = value as Record<string, unknown>
  const report = parseWorkspaceProjectSetupReport(entry.report), ack = parseWorkspaceOfflineSetupReportAck(entry.ack)
  if (entry.schemaVersion !== 2 || Object.keys(entry).length !== 3 || ack.requestID !== report.receipt.requestID ||
    ack.reportSHA256 !== workspaceProjectSetupReportSHA256(report)) return unavailable()
  return { schemaVersion: 2, report, ack }
}

function sameBinding(state: unknown, intent: WorkspaceCheckIntent): boolean { return JSON.stringify(state) === JSON.stringify(intent.binding) }

export class WorkspaceProjectSetupReportStore {
  constructor(private readonly options: {
    storage: CheckRows; store: Pick<ConversationStore, "get">
    admission<T>(task: () => Promise<T>): Promise<T>; getIntent(id: string): Promise<WorkspaceCheckIntent | undefined>
  }) {}

  async retain(report: WorkspaceProjectSetupReport, expected: WorkspaceCheckIntent, stillApproved: () => boolean): Promise<WorkspaceOfflineSetupReportAck> {
    const { storage, store, admission, getIntent } = this.options
    return admission(async () => {
      const [intent, state] = await Promise.all([getIntent(expected.requestID), store.get()])
      if (!intent || JSON.stringify(intent) !== JSON.stringify(expected) || !matchesProjectSetupIntent(intent, report) || !sameBinding(state.workspaceRepository, intent)) {
        throw new WorkspaceProjectSetupIntakeError(409, "PROJECT_SETUP_INTENT_STALE")
      }
      if (!stillApproved()) throw new WorkspaceProjectSetupIntakeError(409, "PROJECT_SETUP_APPROVAL_CHANGED")
      const ack = { requestID: intent.requestID, reportSHA256: workspaceProjectSetupReportSHA256(report), reportedAt: Date.now() }
      const key = prefix + intent.requestID, prior = await storage.get(key)
      if (prior !== undefined) return this.replay(prior, ack)
      const rows = await storage.list({ prefix, limit: limit + 1 })
      if (rows.size >= limit) throw new WorkspaceProjectSetupIntakeError(429, "PROJECT_SETUP_REPORT_LIMIT")
      await storage.put(key, { schemaVersion: 2, report, ack })
      return ack
    })
  }

  private replay(value: unknown, attempt: WorkspaceOfflineSetupReportAck): WorkspaceOfflineSetupReportAck {
    const { ack } = parseRecord(value)
    if (ack.requestID !== attempt.requestID || ack.reportSHA256 !== attempt.reportSHA256) {
      throw new WorkspaceProjectSetupIntakeError(409, "PROJECT_SETUP_REPORT_CONFLICT")
    }
    return ack
  }

  async list(): Promise<WorkspaceProjectSetupRecord[]> {
    const rows = await this.options.storage.list({ prefix, limit: limit + 1 })
    if (rows.size > limit) return unavailable()
    return Array.from(rows, ([key, value]) => {
      const record = parseRecord(value)
      if (key !== prefix + record.ack.requestID) return unavailable()
      return record
    })
  }

  async clear(): Promise<void> {
    const rows = await this.options.storage.list({ prefix })
    await Promise.all([...rows.keys()].map(key => this.options.storage.delete(key)))
  }
}
