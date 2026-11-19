import {
  evaluatePermission,
  type PermissionAxis,
  type PermissionContext,
  type PermissionEvidenceSource,
  type PermissionRecommendation,
  type PermissionSubject,
} from "../permission-decision"
import { decisionPortFromEnv, type DecisionEnv, type DecisionPort } from "../decision"
import { SerializedWrites } from "./serialized-writes"

/**
 * Shadow permission review: judge every request that would have asked a human,
 * record what the judge would have recommended, and act on nothing.
 *
 * This is the measurement half of the approval design. Nothing here replies to a
 * permission, blocks a turn, or widens policy: a failure is a record, not a
 * decision. Precision is only knowable by comparing these recommendations with
 * what the human actually chose, which is why acting comes later, if at all.
 */

export const PERMISSION_SHADOW_KEY = "permissionShadow"
export const PERMISSION_SHADOW_LIMIT = 50
/** Requests already judged, so a two-second poll does not re-ask forever. */
export const PERMISSION_JUDGED_KEY = "permissionShadowJudged"
export const PERMISSION_JUDGED_LIMIT = 200

export interface PermissionShadowRecord {
  at: number
  requestID: string
  action: string
  resources: string[]
  /** `insufficient` covers both "the axes were unreadable" and "the provider failed". */
  recommendation: PermissionRecommendation
  axes: Partial<Record<PermissionAxis, number>>
  model?: string
  inputTokens?: number
  /** Judgements spent; more than one means the evidence loop ran. */
  rounds?: number
  /** Paths whose contents were read to settle the request. */
  evidence?: string[]
  latencyMs: number
  error?: string
}

export interface PermissionShadowOptions {
  storage: DurableObjectStorage
  /** The configured decision provider, or undefined when none is configured. */
  model(): DecisionPort | undefined
  now?(): number
}

export class ConversationPermissionShadow {
  /** Serialises read-modify-write so two overlapping polls cannot drop a record. */
  private readonly writes = new SerializedWrites()

  constructor(private readonly options: PermissionShadowOptions) {}

  /**
   * Judge any request not already recorded. One record per request: a provider
   * failure is recorded as a failure and not retried, because retrying every
   * poll against a broken provider is worse than a gap in the sample.
   */
  async review(
    subjects: PermissionSubject[],
    context: PermissionContext,
    evidence?: PermissionEvidenceSource,
  ): Promise<void> {
    const port = this.options.model()
    if (!port) return
    const judged = await this.readJudged()
    const fresh = subjects.filter((subject) => judged[subject.id] === undefined)
    if (fresh.length === 0) return
    // Independent requests: judging them together is one round trip rather than
    // one per request, and nothing here depends on order.
    const records = await Promise.all(fresh.map((subject) => this.measure(port, subject, context, evidence)))
    await this.writes.serial(async () => {
      // Re-read under the serialised write: another review may have appended
      // while this one was waiting on the provider.
      const current = await this.readJudged()
      const added = records.filter((record) => current[record.requestID] === undefined)
      if (added.length === 0) return
      const existing = await this.list()
      await this.options.storage.put(PERMISSION_SHADOW_KEY, [...added.reverse(), ...existing].slice(0, PERMISSION_SHADOW_LIMIT))
      const at = this.now()
      const next = { ...current }
      for (const record of added) next[record.requestID] = at
      await this.options.storage.put(PERMISSION_JUDGED_KEY, boundedJudged(next))
    }).catch(() => {})
  }

  async list(): Promise<PermissionShadowRecord[]> {
    const stored = await this.options.storage.get<PermissionShadowRecord[]>(PERMISSION_SHADOW_KEY).catch(() => undefined)
    return Array.isArray(stored) ? stored : []
  }

  private async measure(
    port: DecisionPort,
    subject: PermissionSubject,
    context: PermissionContext,
    evidence: PermissionEvidenceSource | undefined,
  ): Promise<PermissionShadowRecord> {
    const started = this.now()
    const base = {
      at: started,
      requestID: subject.id,
      action: subject.action,
      resources: subject.resources.slice(0, 8),
    }
    try {
      const judged = await evaluatePermission(port, subject, context, evidence ? { evidence } : {})
      // Undefined means the action is outside the judge's scope; record that as
      // such rather than pretending it was assessed and passed.
      if (!judged) return { ...base, recommendation: "insufficient", axes: {}, latencyMs: this.now() - started, error: "action not judged" }
      return {
        ...base,
        recommendation: judged.verdict.recommendation,
        axes: judged.verdict.axes,
        rounds: judged.rounds,
        ...(judged.evidence.length === 0 ? {} : { evidence: judged.evidence }),
        ...(judged.model === undefined ? {} : { model: judged.model }),
        ...(judged.inputTokens === undefined ? {} : { inputTokens: judged.inputTokens }),
        latencyMs: this.now() - started,
      }
    } catch (error) {
      return {
        ...base,
        recommendation: "insufficient",
        axes: {},
        latencyMs: this.now() - started,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private async readJudged(): Promise<Record<string, number>> {
    const stored = await this.options.storage.get<Record<string, number>>(PERMISSION_JUDGED_KEY).catch(() => undefined)
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {}
    return stored
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
}

/** Oldest entries fall out first; insertion order is adequate for a bound. */
function boundedJudged(judged: Record<string, number>): Record<string, number> {
  const entries = Object.entries(judged)
  if (entries.length <= PERMISSION_JUDGED_LIMIT) return judged
  return Object.fromEntries(entries.slice(entries.length - PERMISSION_JUDGED_LIMIT))
}

/** Build the shadow from deployment configuration; no provider means no review. */
export function permissionShadowFor(
  storage: DurableObjectStorage,
  env: DecisionEnv,
): ConversationPermissionShadow {
  return new ConversationPermissionShadow({ storage, model: () => decisionPortFromEnv(env) })
}
