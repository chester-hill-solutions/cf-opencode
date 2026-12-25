import { callJson, wasm } from "./runtime.js"

export type StartupSourceJson = "http" | "slack" | "automation" | "webhook" | "retry"

export interface StartupFactsJson {
  branch: boolean
  repository: string
  checkpoint: "pending" | "recorded" | "unknown"
  restored: boolean
  previous: boolean
  network: "unknown" | "off" | "filtered" | "on"
  budget: "capped" | "unspecified"
  timeoutMinutes: number
}

export interface StartupObservationJson {
  session: string
  operation: string
  facts: StartupFactsJson
}

export type StartupObserveResultJson =
  | { ok: true; observation: StartupObservationJson | null }
  | { ok: false; error: string }

export interface StartupMetadataJson {
  aboiteau: Record<string, string | number | boolean>
}

export interface StartupObserveInput {
  key: string | undefined
  unchanged: boolean
  settings: {
    workspaceRepo: string
    dailyBudgetUSD: number
    internetBounds?: unknown
    internet?: unknown
  }
  state: {
    sessionID?: string
    turnID?: string
    budgetReservation?: unknown
    checkpointPending?: boolean
    checkpointManifest?: unknown
    checkpointKey?: string
    workspaceRepository?: unknown
    turnBaseline?: string
    turns?: { id: string; restored?: boolean }[]
  }
}

export interface StartupMetadataInput {
  observed: StartupObservationJson | null
  session: string
  operation: string
  source: StartupSourceJson
}

export const startupContextBackend = {
  startupQueuedSource(queued: unknown): StartupSourceJson {
    return callJson(queued ?? null, (p, l, o, ol) => wasm.startup_queued_source(p, l, o, ol))
  },
  startupObserve(input: StartupObserveInput): StartupObserveResultJson {
    return callJson(input, (p, l, o, ol) => wasm.startup_observe(p, l, o, ol))
  },
  startupMetadata(input: StartupMetadataInput): StartupMetadataJson {
    return callJson(input, (p, l, o, ol) => wasm.startup_metadata(p, l, o, ol))
  },
}
