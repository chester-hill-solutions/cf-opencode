/**
 * Curated model catalogue for the settings selector.
 *
 * The harness cannot enumerate provider models without starting a container, so
 * this is a known-good list with cost/speed tags. `model` stays free-form in
 * settings: the selector offers these, and "Custom…" accepts anything the
 * deployment's providers expose.
 *
 * Selection runs in blood/backend/models.blood; this module owns the curated data.
 */
import { policyBackend as backend } from "./blood/api-policy"

export interface ModelOption {
  providerID: string
  id: string
  name: string
  /** provider/id */
  ref: string
  cost: "free" | "low" | "medium" | "high"
  tags: string[]
  recommended?: boolean
}

export const MODEL_CATALOG: ModelOption[] = [
  {
    providerID: "opencode",
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    ref: "opencode/deepseek-v4.1-flash",
    cost: "low",
    tags: ["fast", "tools"],
    recommended: true,
  },
  {
    providerID: "opencode",
    id: "deepseek-v4.1-flash-free",
    name: "DeepSeek V4.1 Flash Free",
    ref: "opencode/deepseek-v4.1-flash-free",
    cost: "free",
    tags: ["fast", "tools"],
  },
  {
    providerID: "opencode",
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
    ref: "opencode/deepseek-v4-pro",
    cost: "medium",
    tags: ["reasoning", "tools"],
  },
  {
    providerID: "opencode-go",
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash (Go)",
    ref: "opencode-go/deepseek-v4.1-flash",
    cost: "low",
    tags: ["fast", "tools"],
  },
  {
    providerID: "opencode-go",
    id: "kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    ref: "opencode-go/kimi-k3.1-pro",
    cost: "medium",
    tags: ["long-context", "tools"],
  },
  {
    providerID: "opencode-go",
    id: "hy4",
    name: "Hy4",
    ref: "opencode-go/hy4",
    cost: "medium",
    tags: ["tools"],
  },
  {
    providerID: "openai",
    id: "gpt-6.1-terra-fast",
    name: "GPT-6.1 Terra Fast",
    ref: "openai/gpt-6.1-terra-fast",
    cost: "medium",
    tags: ["fast", "tools"],
  },
  {
    providerID: "openai",
    id: "gpt-6.1-terra",
    name: "GPT-6.1 Terra",
    ref: "openai/gpt-6.1-terra",
    cost: "high",
    tags: ["reasoning", "tools"],
  },
]

/** Pick the catalogue entry the harness recommends. */
const catalogJson = JSON.stringify(MODEL_CATALOG)

/** Avoid re-encoding the static catalogue on every selection. */
function encodeModels(models: ModelOption[]): string {
  return models === MODEL_CATALOG ? catalogJson : JSON.stringify(models)
}

export function recommendModel(models: ModelOption[] = MODEL_CATALOG): ModelOption {
  const index = backend.recommendModel(encodeModels(models))
  return models[index]!
}

export function groupByProvider(models: ModelOption[] = MODEL_CATALOG): Record<string, ModelOption[]> {
  const groups: Record<string, ModelOption[]> = {}
  for (const group of backend.groupModels(encodeModels(models))) {
    groups[group.provider] = group.indices.flatMap((index) => {
      const model = models[index]
      return model === undefined ? [] : [model]
    })
  }
  return groups
}

export function findModel(ref: string, models: ModelOption[] = MODEL_CATALOG): ModelOption | undefined {
  const index = backend.findModel(encodeModels(models), ref)
  return index < 0 ? undefined : models[index]
}
