import { backend } from "../blood/backend"
import type { MemoryShadowRecordJson } from "../blood/types"
import { memoryCandidateRequest, memoryVerdict, rulesDecision, systemOneDecision, type DecisionPort } from "../decision"

/**
 * Shadow memory review: decide, after a turn, whether that turn would have been
 * worth remembering — and record the decision instead of acting on it. Nothing
 * here writes memory, starts a runtime, or touches the turn: the review runs
 * after settlement and its failure is invisible to the conversation.
 *
 * Configuration, record field-order projection, list normalization and the
 * bounded newest-first append plan run in blood/backend/memory_shadow.blood.
 * Storage reads/writes, the clock, provider calls and fallback stay here.
 */

const SHADOW = backend.memoryShadowConstants()
export const MEMORY_SHADOW_KEY = SHADOW.key as "memoryShadow"
export const MEMORY_SHADOW_LIMIT = SHADOW.limit as 20

/** One recorded shadow review; fields and order live in MemoryShadowRecordJson. */
export interface MemoryShadowRecord extends MemoryShadowRecordJson {}

export interface MemoryShadowOptions {
  storage: DurableObjectStorage
  /** The configured decision provider, or undefined when none is configured. */
  model(): DecisionPort | undefined
  rules(): DecisionPort
  now?(): number
}

export class ConversationMemoryShadow {
  constructor(private readonly options: MemoryShadowOptions) {}

  /** Review one settled turn. A no-op without a configured provider. */
  async review(turn: { user: string; assistant: string }): Promise<void> {
    const model = this.options.model()
    if (!model) return
    const started = this.now()
    let record: MemoryShadowRecord
    try {
      record = await this.measure("model", model, turn, { started })
    } catch (error) {
      // Fall back to the offline baseline, but keep the failure on the record so
      // a quiet provider problem cannot look like a working filter.
      const reason = error instanceof Error ? error.message : String(error)
      record = await this.measure("rules", this.options.rules(), turn, { started, error: reason })
    }
    await this.append(record)
  }

  async list(): Promise<MemoryShadowRecord[]> {
    const stored = await this.options.storage.get<MemoryShadowRecord[]>(MEMORY_SHADOW_KEY).catch(() => undefined)
    return backend.memoryShadowList({ stored })
  }

  private async measure(
    source: MemoryShadowRecord["source"],
    port: DecisionPort,
    turn: { user: string; assistant: string },
    timing: { started: number; error?: string },
  ): Promise<MemoryShadowRecord> {
    const result = await port.decide(memoryCandidateRequest(turn))
    const verdict = memoryVerdict(result)
    const modelPresent = result.model !== undefined
    const model = modelPresent ? result.model : null
    const inputTokensPresent = result.inputTokens !== undefined
    const inputTokens = inputTokensPresent ? result.inputTokens : null
    return backend.memoryShadowRecord({
      started: timing.started,
      source,
      verdict,
      modelPresent,
      model,
      inputTokensPresent,
      inputTokens,
      latencyMs: this.now() - timing.started,
      errorPresent: timing.error !== undefined,
      error: timing.error ?? null,
    })
  }

  /** Newest first, bounded so evidence cannot grow the conversation state forever. */
  private async append(record: MemoryShadowRecord): Promise<void> {
    const stored = await this.options.storage.get<MemoryShadowRecord[]>(MEMORY_SHADOW_KEY).catch(() => undefined)
    const next = backend.memoryShadowAppend({ stored, record })
    await this.options.storage.put(MEMORY_SHADOW_KEY, next).catch(() => {})
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
}

/** Build the shadow from deployment configuration; no provider means no review. */
export function memoryShadowFor(
  storage: DurableObjectStorage,
  env: { DECISION_URL?: string; DECISION_API_KEY?: string; DECISION_MODEL?: string },
): ConversationMemoryShadow {
  return new ConversationMemoryShadow({
    storage,
    // Built per call so a settings-driven restart or a test override is honoured.
    model: () => {
      const endpoint = backend.memoryShadowConfig({ url: env.DECISION_URL, apiKey: env.DECISION_API_KEY })
      if (!endpoint.configured) return undefined
      const config = backend.memoryShadowConfig({
        url: endpoint.url,
        apiKey: endpoint.apiKey,
        model: env.DECISION_MODEL,
      })
      if (!config.configured) return undefined
      return systemOneDecision({ url: config.url, apiKey: config.apiKey, model: config.model })
    },
    rules: () => rulesDecision(),
  })
}
