/**
 * Operator metrics across strict-tenancy agent Settings DOs.
 *
 * Conversation counters are written to each agent's Settings DO. In strict
 * mode GET /api/metrics must aggregate those sources instead of reading only
 * the legacy global DO; a failed source is reported explicitly, never folded
 * into zeroes or allowed to hide the readable sources.
 */

import { ALERT_SOURCE_LIMIT, AlertSourceLimitError } from "./alert-aggregation"
import type { Env } from "./env"
import { settingsDo } from "./worker-routes"
import { enumerateAgents, selectAgents, type AgentRef, type TenancyDatabase } from "./tenancy"
import { agentSettingsName, type SettingsEnv, type SettingsHandle } from "./vault"

export interface MetricsRouteEnv extends SettingsEnv {
  TENANCY?: TenancyDatabase
}

export interface MetricsRouteDeps {
  listAgents?: (env: Pick<MetricsRouteEnv, "TENANCY">) => Promise<{ agents: AgentRef[]; rejected: number }>
  settings?: (agent: AgentRef) => SettingsHandle
  concurrency?: number
}

export interface MetricsSourceFailure {
  agent: AgentRef
  settings: string
  error: string
}

export interface MetricsTotals {
  metrics: Record<string, number>
  sources: string[]
  failures: MetricsSourceFailure[]
  rejectedAgents: number
}

function finiteCounter(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

export function metricsRecord(value: unknown): Record<string, number> {
  if (value === undefined) return {}
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("metrics payload is not an object")
  const metrics: Record<string, number> = {}
  for (const [name, counter] of Object.entries(value)) {
    const parsed = finiteCounter(counter)
    if (parsed === undefined) throw new Error(`metric ${name} is not a finite nonnegative number`)
    metrics[name] = parsed
  }
  return metrics
}

async function mapLimited<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    const index = next++
    if (index >= items.length) return
    results[index] = await work(items[index] as T)
    return worker()
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

async function readMetrics(handle: SettingsHandle, date: string): Promise<Record<string, number>> {
  const response = await handle.fetch(`https://settings/metrics?date=${encodeURIComponent(date)}`)
  if (!response.ok) throw new Error(`/metrics responded ${response.status}`)
  const body = await response.json() as { metrics?: unknown }
  return metricsRecord(body.metrics)
}

/** Sum today's (or a requested UTC date's) counters across every registered agent. */
export async function collectMetrics(
  env: MetricsRouteEnv,
  date: string,
  deps: MetricsRouteDeps = {},
): Promise<MetricsTotals> {
  const enumerated = await (deps.listAgents ?? enumerateAgents)(env)
  const selected = selectAgents(enumerated.agents)
  const rejectedAgents = enumerated.rejected + selected.rejected
  const agents = selected.agents
  if (agents.length > ALERT_SOURCE_LIMIT) throw new AlertSourceLimitError(agents.length)
  const settingsFor = deps.settings ?? ((agent: AgentRef) => env.SETTINGS.getByName(agentSettingsName(agent)))
  const concurrency = Math.max(1, Math.floor(deps.concurrency ?? 8))
  type AgentRead =
    | { agent: AgentRef; settings: string; values: Record<string, number> }
    | { agent: AgentRef; settings: string; error: string }
  const reads: AgentRead[] = await mapLimited(agents, concurrency, async (agent): Promise<AgentRead> => {
    const settings = agentSettingsName(agent)
    try {
      return { agent, settings, values: await readMetrics(settingsFor(agent), date) }
    } catch (error) {
      return { agent, settings, error: error instanceof Error ? error.message : String(error) }
    }
  })
  const metrics: Record<string, number> = {}
  const sources: string[] = []
  const failures: MetricsSourceFailure[] = []
  for (const read of reads) {
    if ("error" in read) {
      failures.push({ agent: read.agent, settings: read.settings, error: read.error })
      continue
    }
    for (const [name, value] of Object.entries(read.values)) metrics[name] = (metrics[name] ?? 0) + value
    sources.push(read.settings)
  }
  return { metrics, sources, failures, rejectedAgents }
}

/** GET /api/metrics: global in legacy mode, per-agent aggregate when TENANCY is bound. */
export async function metricsApiRoute(env: Env, url: URL): Promise<Response> {
  if (!env.TENANCY) return settingsDo(env, `/metrics${url.search}`)
  const date = url.searchParams.get("date") ?? new Date().toISOString().slice(0, 10)
  try {
    const totals = await collectMetrics(env, date)
    return Response.json({ date, metrics: totals.metrics, sources: totals.sources.length,
      rejectedAgents: totals.rejectedAgents, failures: totals.failures })
  } catch (error) {
    if (error instanceof AlertSourceLimitError) {
      return Response.json({ error: "metrics fan-out limit exceeded", code: "metrics_source_limit" }, { status: 503 })
    }
    throw error
  }
}
