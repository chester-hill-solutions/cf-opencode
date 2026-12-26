import { callJson, wasm } from "./runtime.js"

type Reply = { action: "reply"; status: number; body: { error: string; field?: string } | null }
type View = { action: "view" }
interface Editable {
  workspaceRepo: string
  workspaceBranch: string
  model: string
  streaming: boolean
  pollSeconds: number
}
type Selection = Pick<Editable, "model" | "streaming" | "pollSeconds"> & { action: "select" }

function editable({ workspaceRepo, workspaceBranch, model, streaming, pollSeconds }: Editable) {
  return { workspaceRepo, workspaceBranch, model, streaming, pollSeconds }
}

// Preserve the exact key set without serializing unknown values or repository
// credentials. JSON escaping is identity on every legal key and model token.
function selectionFacts(body: Record<string, unknown> | null) {
  if (!body) return null
  return Object.fromEntries(Object.keys(body).map(key => {
    const value = body[key]
    if (key === "model" && typeof value === "string") return [key, JSON.stringify(value).slice(1, -1)]
    if (key === "streaming" && typeof value === "boolean") return [key, value]
    if ((key === "expectedVersion" || key === "pollSeconds") && typeof value === "number") return [key, value]
    return [JSON.stringify(key).slice(1, -1), null]
  }))
}

function plan<T>(input: Record<string, unknown>): T {
  return callJson(input, wasm.agent_preferences)
}

export const agentPreferencesBackend = {
  preferencesGate(agent: boolean, valid: boolean, method?: string): Reply | View | { action: "read" } {
    return plan({ step: "gate", agent, valid, method })
  },
  preferencesRevision(revision: string, header: string | null): { readModel: boolean } {
    return plan({ step: "revision", revision, header })
  },
  preferencesSelection(body: Record<string, unknown> | null, { version, model }: Editable & { version: number },
    approved: string | null): Reply | Selection {
    return plan({ step: "select", body: selectionFacts(body), version, currentModel: model, approved })
  },
  preferencesInvalid(step: "branch" | "repository"): Reply {
    return plan({ step })
  },
  preferencesFinish(view: Editable & { version: number }, patch: Editable, sameNetwork: boolean, policyChanged: boolean):
    View | { action: "save"; version: number } {
    return plan({ step: "finish", current: editable(view), next: editable(patch), version: view.version,
      sameNetwork, policyChanged })
  },
}
