import { useState } from "react"
import { Button, Field, FieldDescription, FieldLabel, Input, NativeSelect } from "@aboiteau/ui"
import type { AgentModel } from "../../src/agent-providers"
import { isTurnModel } from "../../src/turn-model"
import { useAgentResource } from "./use-agent-resource"
import type { SettingsState } from "./use-settings"

function readModels(value: unknown): AgentModel[] {
  if (!value || typeof value !== "object" || !("models" in value) || !Array.isArray(value.models)) throw new Error()
  return value.models.filter(model => isTurnModel(model?.ref) && typeof model.name === "string" &&
    typeof model.id === "string" && typeof model.providerID === "string" && model.enabled === true)
}

export function useModels() {
  return useAgentResource("/api/agent/models", readModels)
}

type Catalogue = ReturnType<typeof useModels>

function status(catalogue: Catalogue, current: string, matches: number) {
  if (catalogue.status === "loading") return "Loading models from OpenCode…"
  if (catalogue.status === "error") return "Couldn’t load models. Your selection is unchanged."
  if (!catalogue.data.length) return "No models available. Check your provider connection and refresh."
  if (!catalogue.data.some(model => model.ref === current)) return "This model isn’t currently available. Check your provider or choose another model."
  if (!matches) return "No models match your search. Try another name or provider."
  return matches === 1 ? "1 available model" : matches + " available models"
}

function modelGroups(models: AgentModel[]) {
  const groups = new Map<string, AgentModel[]>()
  for (const model of models) {
    const group = groups.get(model.providerID) ?? []
    group.push(model)
    groups.set(model.providerID, group)
  }
  return [...groups].map(([provider, items]) => (
    <optgroup label={provider} key={provider}>
      {items.map(({ ref, name, id }) => <option key={ref} value={ref}>{name === id ? ref : name + " · " + ref}</option>)}
    </optgroup>
  ))
}

export function ModelChoice({ state, catalogue }: { state: SettingsState; catalogue: Catalogue }) {
  const [query, setQuery] = useState("")
  const current = state.draft.model
  const filter = query.trim().toLowerCase()
  const models = catalogue.status === "ready" ? catalogue.data : []
  const matches = models.filter(model => (model.ref + " " + model.name).toLowerCase().includes(filter))
  return (
    <div className="model-choice">
      <div className="model-tools">
        <Field>
          <FieldLabel htmlFor="model-search">Search models</FieldLabel>
          <Input id="model-search" type="search" value={query} placeholder="Model name, ID or provider"
            autoComplete="off" spellCheck={false} disabled={!models.length}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter") event.preventDefault() }} />
        </Field>
        <Button type="button" variant="outline" size="sm" onPress={catalogue.refresh} isDisabled={catalogue.status === "loading"}>
          {catalogue.status === "error" ? "Retry catalogue" : "Refresh models"}
        </Button>
      </div>
      <Field>
        <FieldLabel htmlFor="modelSelect">Default model</FieldLabel>
        <NativeSelect id="modelSelect" value={current} disabled={!matches.length} aria-describedby="model-status"
          onChange={event => { state.update("model", event.target.value); setQuery("") }}>
          {!matches.some(model => model.ref === current) && <option value={current} disabled>{current}</option>}
          {modelGroups(matches)}
        </NativeSelect>
        <FieldDescription role="status" id="model-status">
          {status(catalogue, current, matches.length)}
        </FieldDescription>
      </Field>
    </div>
  )
}
