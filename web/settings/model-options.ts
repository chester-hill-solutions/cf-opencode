import type { AgentModel } from "../../src/agent-providers"

const levels = [
  ["none", "None"], ["minimal", "Minimal"], ["low", "Low"], ["medium", "Medium"],
  ["high", "High"], ["xhigh", "Extra high"], ["max", "Max"],
] as const

export type ModelChoice = AgentModel & { efforts: { ref: string; label: string }[] }

function supportedEfforts(model: AgentModel, rows: Map<string, AgentModel>) {
  const efforts = [{ ref: model.ref, label: "Default" }]
  if (model.enabled && !model.ref.includes("#")) for (const [id, label] of levels) {
    const ref = model.ref + "#" + id
    if (rows.get(ref)?.enabled) efforts.push({ ref, label })
  }
  return efforts
}

/** Fold a recognized reasoning suffix only when the catalogue includes its base model.
 * Unknown variants and standalone references remain independently selectable. */
export function modelOptions(models: AgentModel[]) {
  const rows = new Map(models.map(model => [model.ref, model]))
  const choices: ModelChoice[] = []
  for (const model of models) {
    const [base, suffix] = model.ref.split("#")
    if (suffix && base && rows.get(base)?.enabled && levels.some(([id]) => id === suffix)) continue
    choices.push({ ...model, efforts: supportedEfforts(model, rows) })
  }
  return choices.sort((left, right) => left.providerID.localeCompare(right.providerID) || left.name.localeCompare(right.name))
}
