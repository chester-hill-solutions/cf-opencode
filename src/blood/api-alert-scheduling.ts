import { callJson, wasm } from "./runtime.js"

export interface AlertSchedulingConstantsJson {
  sourceFailureMetric: string
  sourceFailedEvent: string
  sourcesPartialEvent: string
  escalationFailedEvent: string
  metricsPath: string
  leasesPath: string
  alertsCheckPath: string
  escalationSeverity: "escalation"
}

export interface AlertSchedulingAgentJson {
  tenantID: string
  agentID: string
}

export interface AlertSchedulingFailureJson {
  agent: AlertSchedulingAgentJson
  settings: string
  error: string
}

export interface AlertSchedulingSourcesJson {
  metrics: Record<string, number>
  spendUSD: number
  budgetUSD: number
  sources: string[]
  failures: AlertSchedulingFailureJson[]
  rejectedAgents: number
  residual: string[]
}

export interface AlertSchedulingLogEntryJson {
  event: string
  fields: Record<string, unknown>
}

export interface AlertSchedulingSourceLogsJson {
  logs: AlertSchedulingLogEntryJson[]
  escalationRead: boolean
}

export interface AlertSchedulingLeasesJson {
  cap: unknown
  active: number
}

export interface AlertSchedulingCheckRequestJson {
  path: string
  body: {
    metrics: Record<string, number>
    spendUSD: number
    budgetUSD: number
    leases: AlertSchedulingLeasesJson
  }
}

export interface AlertSchedulingReserveJson {
  path: string
  body: { name: string; value: number | null }
}

export interface AlertSchedulingAlertJson {
  name: string
  message: string
  value: number
  severity: "escalation"
}

export interface AlertSchedulingEscalationPlanJson {
  post: boolean
  failed: number
  metric: string
  reserve: AlertSchedulingReserveJson | null
  alert: AlertSchedulingAlertJson | null
}

/** Scheduled-alert decisions live in blood/backend/alert_scheduling.blood. */
export const alertSchedulingBackend = {
  alertSchedulingConstants(): AlertSchedulingConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.alert_scheduling_constants(p, l, o, ol))
  },
  alertSchedulingSourceLogs(input: { sources: AlertSchedulingSourcesJson }): AlertSchedulingSourceLogsJson {
    return callJson(input, (p, l, o, ol) => wasm.alert_scheduling_source_logs(p, l, o, ol))
  },
  alertSchedulingCheckRequest(input: { sources: AlertSchedulingSourcesJson; leases: unknown }): AlertSchedulingCheckRequestJson {
    return callJson(input, (p, l, o, ol) => wasm.alert_scheduling_check_request(p, l, o, ol))
  },
  alertSchedulingEscalationPlan(input: { failures: AlertSchedulingFailureJson[]; metrics: unknown }): AlertSchedulingEscalationPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.alert_scheduling_escalation_plan(p, l, o, ol))
  },
  alertSchedulingEscalationFailureLog(input: { failed: number; error: string }): AlertSchedulingLogEntryJson {
    return callJson(input, (p, l, o, ol) => wasm.alert_scheduling_escalation_failure_log(p, l, o, ol))
  },
}
