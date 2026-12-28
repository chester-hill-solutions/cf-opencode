/**
 * Alert inputs across the tenant's agents.
 *
 * In strict tenancy each agent owns a Settings DO, so today's counters, spend
 * and budget are the sum of those DOs. The pre-tenant global DO is never read
 * there: the default agent holds the backfilled copy of its counters, so adding
 * both would double count. The excluded DO is recorded as the residual instead.
 */

import {
  enumerateAgents,
  selectAgents,
  type AgentRef,
  type AgentSelection,
  type TenancyDatabase,
} from "./tenancy"
import { agentSettingsName, type SettingsEnv, type SettingsHandle } from "./vault"
import { settingsDo } from "./worker-routes"
import { alertAggregationBackend as backend } from "./blood/api-alert-aggregation"

const ALERT_AGGREGATION = backend.alertAggregationConstants()

/** Above this many agents the fan-out refuses to run instead of truncating. */
export const ALERT_SOURCE_LIMIT = ALERT_AGGREGATION.sourceLimit
/** Agent reads in flight at once; each agent costs three Settings requests. */
export const ALERT_SOURCE_CONCURRENCY = ALERT_AGGREGATION.sourceConcurrency

export interface AlertSourceEnv extends SettingsEnv {
  TENANCY?: TenancyDatabase
}

export interface AlertAggregationDeps {
  /** Agent enumeration seam; defaults to {@link enumerateAgents}. */
  listAgents?: (env: Pick<AlertSourceEnv, "TENANCY">) => Promise<AgentSelection>
  /** Settings handle for one agent; defaults to its `tenant:<t>:agent:<a>` DO. */
  settings?: (agent: AgentRef) => SettingsHandle
  /** Agent reads in flight at once; defaults to {@link ALERT_SOURCE_CONCURRENCY}. */
  concurrency?: number
  /** UTC day for metrics; spend and budgets still reflect today. */
  date?: string
}

/** One Settings DO that could not be read; its values are absent, never zero. */
export interface AlertSourceFailure {
  agent: AgentRef
  settings: string
  error: string
}

export interface AlertSources {
  /** Counter totals summed across every readable source. */
  metrics: Record<string, number>
  /** Today's actual spend summed across every readable source. */
  spendUSD: number
  /**
   * Daily budgets summed across every readable source. The aggregate view
   * evaluates this as one tenant-level budget; per-agent budget authority in
   * admission is unchanged.
   */
  budgetUSD: number
  /** Settings DOs whose values are included in the totals, in agent order. */
  sources: string[]
  /** Unreadable sources; a failure never contributes an empty payload. */
  failures: AlertSourceFailure[]
  /** D1 rows left out because they cannot address a Settings DO. */
  rejectedAgents: number
  /**
   * DOs deliberately left out of the totals. Strict mode records the
   * pre-tenant global DO here instead of adding its counters a second time.
   */
  residual: string[]
}

/** The registry is larger than the reviewed fan-out cap; refuse, don't truncate. */
export class AlertSourceLimitError extends Error {
  constructor(readonly agentCount: number) {
    super(backend.alertSourceLimitMessage({ agentCount }).error)
    this.name = "AlertSourceLimitError"
  }
}

interface SourceValues {
  metrics: Record<string, number>
  spendUSD: number
  budgetUSD: number
}

/** One agent's read: either its values or the reason they are absent. */
type AgentRead =
  | { agent: AgentRef; settings: string; values: SourceValues }
  | { agent: AgentRef; settings: string; error: string }

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Unreachable after a Blood-requested payload property read throws. */
function afterPayloadAccess(value: unknown): never {
  throw new Error(`payload property access did not throw: ${String(value)}`)
}

async function settingsJson<T>(handle: SettingsHandle, path: string): Promise<T> {
  const response = await handle.fetch(`https://settings${path}`)
  if (!response.ok) {
    throw new Error(backend.alertSourceResponseError({ path, status: response.status }).error)
  }
  return await response.json() as T
}

function metricsPath(date: string | undefined): string {
  return date === undefined ? "/metrics" : `/metrics?date=${encodeURIComponent(date)}`
}

export function metricsRecord(value: unknown): Record<string, number> {
  const plan = backend.alertSourceValues({ metrics: { metrics: value }, usage: {}, settings: {} })
  if (!plan.ok) throw new Error(plan.error)
  return plan.metrics
}

/** One DO's alert inputs; any unreadable field fails the whole source. */
async function readSource(handle: SettingsHandle, date?: string): Promise<SourceValues> {
  const [metrics, usage, settings] = await Promise.all([
    settingsJson<{ metrics?: unknown }>(handle, metricsPath(date)),
    settingsJson<{ costUSD?: unknown }>(handle, "/usage/today"),
    settingsJson<{ dailyBudgetUSD?: unknown }>(handle, "/get"),
  ])
  const plan = backend.alertSourceValues({ metrics, usage, settings })
  if (!plan.ok) {
    const target = plan.throwTarget
    if (target === "metrics") return afterPayloadAccess(metrics.metrics)
    if (target === "usage") return afterPayloadAccess(usage.costUSD)
    if (target === "settings") return afterPayloadAccess(settings.dailyBudgetUSD)
    throw new Error(plan.error)
  }
  return { metrics: plan.metrics, spendUSD: plan.spendUSD, budgetUSD: plan.budgetUSD }
}

/** Run `work` over `items` with at most `limit` in flight, preserving order. */
export async function mapLimited<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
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

/** Strict source set: every registered agent, never the global DO. */
async function collectAgents(env: AlertSourceEnv, deps: AlertAggregationDeps): Promise<AlertSources> {
  const enumerated = await (deps.listAgents ?? enumerateAgents)(env)
  const selected = selectAgents(enumerated.agents)
  const rejectedAgents = enumerated.rejected + selected.rejected
  const agents = selected.agents
  if (!backend.alertSourceLimit({ agentCount: agents.length }).ok) throw new AlertSourceLimitError(agents.length)
  const settingsFor = deps.settings ?? ((agent: AgentRef) => env.SETTINGS.getByName(agentSettingsName(agent)))
  const concurrency = backend.alertSourceConcurrency({ concurrency: deps.concurrency }).value
  const reads = await mapLimited<AgentRef, AgentRead>(agents, concurrency, async (agent) => {
    const settings = agentSettingsName(agent)
    try {
      return { agent, settings, values: await readSource(settingsFor(agent), deps.date) }
    } catch (error) {
      return { agent, settings, error: errorText(error) }
    }
  })
  const sources = backend.alertSourceAggregate({ reads, rejectedAgents })
  return {
    metrics: sources.metrics,
    spendUSD: sources.spendUSD,
    budgetUSD: sources.budgetUSD,
    sources: sources.sources,
    failures: sources.failures,
    rejectedAgents: sources.rejectedAgents,
    residual: sources.residual,
  }
}

/** Read the registered agents with bounded concurrency and a hard fan-out cap. */
export async function collectAlertSources(
  env: AlertSourceEnv,
  deps: AlertAggregationDeps = {},
): Promise<AlertSources> {
  return collectAgents(env, deps)
}

/** GET /api/metrics: global in legacy mode, per-agent aggregate when TENANCY is bound. */
export async function metricsApiRoute(env: AlertSourceEnv, url: URL): Promise<Response> {
  if (!env.TENANCY) return settingsDo(env, `/metrics${url.search}`)
  const date = url.searchParams.get("date") ?? new Date().toISOString().slice(0, 10)
  try {
    const sources = await collectAlertSources(env, { date })
    return Response.json({ date, metrics: sources.metrics, sources: sources.sources.length,
      rejectedAgents: sources.rejectedAgents, failures: sources.failures })
  } catch (error) {
    if (error instanceof AlertSourceLimitError) {
      return Response.json({ error: "metrics fan-out limit exceeded", code: "metrics_source_limit" }, { status: 503 })
    }
    throw error
  }
}
