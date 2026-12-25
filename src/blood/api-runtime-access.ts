import { callJson, wasm } from "./runtime.js"

export interface RuntimeAccessWarmGateInputJson {
  ready?: boolean
  running?: boolean
  portPresent?: boolean
  generationPresent?: boolean
}

export interface RuntimeAccessWarmGateJson {
  ok: boolean
  error: string
}

export interface RuntimeAccessReadyMatchInputJson {
  capturedReady?: boolean
  capturedRunning?: boolean
  capturedPortPresent?: boolean
  currentReady?: boolean
  currentRunning?: boolean
  samePort?: boolean
  capturedGenerationPresent?: boolean
  capturedGeneration?: string
  currentGenerationPresent?: boolean
  currentGeneration?: string
}

export const runtimeAccessBackend = {
  runtimeAccessWarmGate(input: RuntimeAccessWarmGateInputJson): RuntimeAccessWarmGateJson {
    return callJson(input, (p, l, o, ol) => wasm.runtime_access_warm_gate(p, l, o, ol))
  },
  runtimeAccessReadyMatch(input: RuntimeAccessReadyMatchInputJson): boolean {
    return callJson(input, (p, l, o, ol) => wasm.runtime_access_ready_match(p, l, o, ol))
  },
}
