/**
 * Alert inputs across the tenant's agents.
 *
 * In strict tenancy each agent owns a Settings DO, so today's counters, spend
 * and budget are the sum of those DOs. The pre-tenant global DO is never read
 * there: the default agent holds the backfilled copy of its counters, so adding
 * both would double count. The excluded DO is recorded as the residual instead.
 * Legacy mode keeps reading the global DO exactly as the single-tenant cron did.
 */

import {
  enumerateAgents,
  selectAgents,
  tenancyMode,
  type AgentRef,
  type AgentSelection,
  type TenancyDatabase,
} from "./tenancy"
import { agentSettingsName, conversationSettings, type SettingsEnv, type SettingsHandle } from "./vault"
import { backend } from "./blood/backend"

const ALERT_AGGREGATION = backend.alertAggregationConstants()

/** Above this many agents the fan-out refuses to run instead of truncating. */
export const ALERT_SOURCE_LIMIT = ALERT_AGGREGATION.sourceLimit
/** Agent reads in flight at once; each agent costs three Settings requests. */
export const ALERT_SOURCE_CONCURRENCY = ALERT_AGGREGATION.sourceConcurrency

export interface AlertSourceEnv extends SettingsEnv {
  TENANCY?: TenancyDatabase
  TENANCY_MODE?: string
}

export interface AlertAggregationDeps {
  /** Agent enumeration seam; defaults to {@link enumerateAgents}. */
  listAgents?: (env: Pick<AlertSourceEnv, "TENANCY">) => Promise<AgentSelection>
  /** Settings handle for one agent; defaults to its `tenant:<t>:agent:<a>` DO. */
  settings?: (agent: AgentRef) => SettingsHandle
  /** Agent reads in flight at once; defaults to {@link ALERT_SOURCE_CONCURRENCY}. */
  concurrency?: number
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
   * pre-tenant global DO here instead of adding its counters a second time;
   * legacy mode reads it as the only source, so nothing is residual.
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

/** One DO's alert inputs; any unreadable field fails the whole source. */
async function readSource(handle: SettingsHandle): Promise<SourceValues> {
  const [metrics, usage, settings] = await Promise.all([
    settingsJson<{ metrics?: unknown }>(handle, "/metrics"),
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

/** Pre-tenant source: the global DO, read exactly as the single-tenant cron did. */
async function collectLegacy(env: AlertSourceEnv): Promise<AlertSources> {
  const handle = conversationSettings(env, undefined)
  const [metricsRes, usageRes, settingsRes] = await Promise.all([
    handle.fetch("https://settings/metrics"),
    handle.fetch("https://settings/usage/today"),
    handle.fetch("https://settings/get"),
  ])
  // Same tolerance as checkAlerts before aggregation: an unreadable global
  // response reads as zero rather than turning the whole cron into an error.
  const [metricsBody, usageBody, settingsBody] = await Promise.all([
    metricsRes.json<{ metrics?: Record<string, number> }>().catch(() => ({ metrics: {} })),
    usageRes.json<{ costUSD?: number }>().catch(() => ({ costUSD: 0 })),
    settingsRes.json<{ dailyBudgetUSD?: number }>().catch(() => ({ dailyBudgetUSD: 0 })),
  ])
  const plan = backend.alertSourceLegacySources({
    metrics: metricsBody,
    usage: usageBody,
    settings: settingsBody,
  })
  if (!plan.ok) {
    const target = plan.throwTarget
    if (target === "metrics") return afterPayloadAccess(metricsBody.metrics)
    if (target === "usage") return afterPayloadAccess(usageBody.costUSD)
    if (target === "settings") return afterPayloadAccess(settingsBody.dailyBudgetUSD)
    throw new Error(plan.error)
  }
  return {
    metrics: plan.metrics,
    spendUSD: plan.spendUSD,
    budgetUSD: plan.budgetUSD,
    sources: plan.sources,
    failures: plan.failures,
    rejectedAgents: plan.rejectedAgents,
    residual: plan.residual,
  }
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
      return { agent, settings, values: await readSource(settingsFor(agent)) }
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

/**
 * Read alert inputs from every source tenancy says to read. Strict mode fans
 * out to the agents' Settings DOs with bounded concurrency and fails when the
 * registry exceeds the cap; legacy mode reads the global DO.
 */
export async function collectAlertSources(
  env: AlertSourceEnv,
  deps: AlertAggregationDeps = {},
): Promise<AlertSources> {
  const mode = tenancyMode(env)
  return mode === "legacy" ? collectLegacy(env) : collectAgents(env, deps)
}
