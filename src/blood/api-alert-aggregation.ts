import { callJson, callOut, wasm } from "./runtime.js"

export interface AlertAggregationConstantsJson {
  sourceLimit: 100
  sourceConcurrency: 8
  legacySettingsName: "global"
}

export type AlertSourceThrowTargetJson = "" | "metrics" | "usage" | "settings"

export interface AlertSourceFailurePlanJson {
  ok: false
  error: string
  throwTarget: AlertSourceThrowTargetJson
}

export type AlertSourceValuesPlanJson =
  | AlertSourceFailurePlanJson
  | {
    ok: true
    error: ""
    throwTarget: ""
    metrics: Record<string, number>
    spendUSD: number
    budgetUSD: number
  }

export interface AlertSourceFailureJson {
  agent: { tenantID: string; agentID: string }
  settings: string
  error: string
}

export type AlertSourceLegacyPlanJson =
  | AlertSourceFailurePlanJson
  | {
    ok: true
    error: ""
    throwTarget: ""
    metrics: Record<string, number>
    spendUSD: number
    budgetUSD: number
    sources: string[]
    failures: AlertSourceFailureJson[]
    rejectedAgents: number
    residual: string[]
  }

export interface AlertSourceAggregateJson {
  metrics: Record<string, number>
  spendUSD: number
  budgetUSD: number
  sources: string[]
  failures: AlertSourceFailureJson[]
  rejectedAgents: number
  residual: string[]
}

export const alertAggregationBackend = {
  alertAggregationConstants(): AlertAggregationConstantsJson {
    return JSON.parse(callOut((out, outLength) =>
      wasm.alert_aggregation_constants(out, outLength))) as AlertAggregationConstantsJson
  },
  alertSourceLimit(input: { agentCount: number }): { ok: boolean; error: string } {
    return callJson(input, (p, l, o, ol) => wasm.alert_source_limit(p, l, o, ol))
  },
  alertSourceLimitMessage(input: { agentCount: number }): { error: string } {
    return callJson(input, (p, l, o, ol) => wasm.alert_source_limit_message(p, l, o, ol))
  },
  alertSourceResponseError(input: { path: string; status: number }): { error: string } {
    return callJson(input, (p, l, o, ol) => wasm.alert_source_response_error(p, l, o, ol))
  },
  alertSourceValues(input: { metrics: unknown; usage: unknown; settings: unknown }): AlertSourceValuesPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.alert_source_values(p, l, o, ol))
  },
  alertSourceLegacySources(input: { metrics: unknown; usage: unknown; settings: unknown }): AlertSourceLegacyPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.alert_source_legacy_sources(p, l, o, ol))
  },
  alertSourceConcurrency(input: { concurrency?: number | null }): { value: number } {
    return callJson(input, (p, l, o, ol) => wasm.alert_source_concurrency(p, l, o, ol))
  },
  alertSourceAggregate(input: { reads: unknown[]; rejectedAgents: number }): AlertSourceAggregateJson {
    return callJson(input, (p, l, o, ol) => wasm.alert_source_aggregate(p, l, o, ol))
  },
}
