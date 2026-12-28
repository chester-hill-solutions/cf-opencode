import {
  Button, Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList,
  Dial, Field, FieldDescription, FieldLabel,
} from "@aboiteau/ui"
import type { AgentModel } from "../../src/agent-providers"
import { isTurnModel } from "../shared/contracts/turn-model"
import { modelOptions, type ModelChoice as Choice } from "./model-options"
import { useAgentResource } from "./use-agent-resource"
import type { SettingsState } from "./use-settings"

function readModels(value: unknown) {
  if (!value || typeof value !== "object" || !("models" in value) || !Array.isArray(value.models)) throw new Error()
  const models: AgentModel[] = value.models.filter(model => isTurnModel(model?.ref) && typeof model.name === "string" &&
    typeof model.id === "string" && typeof model.providerID === "string" && typeof model.enabled === "boolean")
  return modelOptions(models)
}

export function useModels() {
  return useAgentResource("/api/agent/models", readModels)
}

type Catalogue = ReturnType<typeof useModels>

export function selectedModel(catalogue: Catalogue, current: string) {
  if (catalogue.status !== "ready") return
  return catalogue.data.find(model => model.enabled && model.efforts.some(effort => effort.ref === current))
}

function status(catalogue: Catalogue, selected: Choice | undefined) {
  if (catalogue.status === "loading") return "Loading models from OpenCode…"
  if (catalogue.status === "error") return "Couldn’t load models. Your selection is unchanged."
  if (!catalogue.data.some(model => model.enabled)) return "No models available. Check your provider connection and refresh."
  if (!selected) return "This model isn’t currently available. Check your provider or choose another model."
  const count = catalogue.data.filter(model => model.enabled).length
  return count === 1 ? "1 available model" : count + " available models"
}

function modelLabel(model: Choice) {
  return model.name === model.id ? model.ref : model.name + " · " + model.ref
}

function ModelSearch({ models, state, selected }: { models: Choice[]; state: SettingsState; selected?: Choice }) {
  return (
    <Combobox aria-label="Default model" aria-describedby="model-status"
      selectedKey={selected?.ref ?? null} onSelectionChange={key => {
        if (typeof key === "string" && key !== selected?.ref) state.update("model", key)
      }}
      allowsEmptyCollection isDisabled={!models.length || state.pending}
      defaultItems={models} disabledKeys={models.filter(model => !model.enabled).map(model => model.ref)}>
      <ComboboxInput id="modelSelect" disabled={!models.length || state.pending} placeholder="Search models or providers" autoCapitalize="none" spellCheck={false}
        onFocus={event => {
          event.currentTarget.scrollIntoView({ block: "nearest", behavior: "instant" })
          event.currentTarget.select()
        }} />
      <ComboboxContent className="model-menu">
        <ComboboxList<Choice> renderEmptyState={() => <ComboboxEmpty>No matching models</ComboboxEmpty>}>
          {model => (
            <ComboboxItem id={model.ref} textValue={modelLabel(model)}>
              <span>
                <strong>{model.name}</strong>
                <small>{model.ref}{!model.enabled ? " · Unavailable" : model.efforts.length > 1 && " · Adjustable effort"}</small>
              </span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  )
}

export function ModelChoice({ state, catalogue }: { state: SettingsState; catalogue: Catalogue }) {
  const current = state.draft.model
  const selected = selectedModel(catalogue, current)
  return (
    <div className="model-choice">
      <div className="model-tools">
        <Field>
          <FieldLabel htmlFor="modelSelect">Default model</FieldLabel>
          <ModelSearch models={catalogue.status === "ready" ? catalogue.data : []} selected={selected} state={state} />
        </Field>
        <Button type="button" size="sm" variant="outline" onPress={catalogue.refresh} isDisabled={catalogue.status === "loading"}>
          {catalogue.status === "error" ? "Retry catalogue" : "Refresh models"}
        </Button>
      </div>
      <FieldDescription role="status" id="model-status">
        <strong>{current}</strong> · {status(catalogue, selected)}
        {catalogue.status === "ready" && catalogue.freshness && " · " + catalogue.freshness}
      </FieldDescription>
      {selected && selected.efforts.length > 1 && (
        <Dial label="Reasoning effort" disabled={state.pending} options={selected.efforts.map(option => option.label)}
          value={selected.efforts.findIndex(option => option.ref === current)}
          onChange={index => {
            const effort = selected.efforts[index]
            if (effort) state.update("model", effort.ref)
          }} />
      )}
    </div>
  )
}
