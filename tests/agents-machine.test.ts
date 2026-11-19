import { describe, expect, test } from "bun:test"
import {
  initialAgentState,
  reduceAgents,
  type Agent,
  type AgentError,
} from "../web/agents/machine"

const alpha: Agent = {
  id: "alpha",
  tenant: "default",
  name: "Alpha",
  description: "A helper",
  enabled: true,
  default: true,
  createdAt: 1,
  updatedAt: 1,
}
const beta: Agent = { ...alpha, id: "beta", name: "Beta", default: false }
const loadError: AgentError = { scope: "load", message: "Unavailable", offline: true }
const saveError: AgentError = { scope: "save", message: "Rejected", offline: false }

describe("agent identity reducer", () => {
  test("starts empty with the stored token", () => {
    const state = initialAgentState("token")
    expect(state.status).toBe("empty")
    expect(state.token).toBe("token")
  })

  test("switches token and discards data authenticated by the previous token", () => {
    const loaded = reduceAgents(initialAgentState(), {
      type: "load-success",
      agents: [alpha],
      token: "old-token",
    })
    const state = reduceAgents(loaded, { type: "token", token: "new-token" })
    expect(state.token).toBe("new-token")
    expect(state.activeToken).toBe("")
    expect(state.agents).toEqual([])
    expect(state.status).toBe("empty")
  })

  test("loads and remembers the successful token in state", () => {
    const state = reduceAgents(initialAgentState(), { type: "load-success", agents: [alpha], token: "token" })
    expect(state.status).toBe("ready")
    expect(state.activeToken).toBe("token")
    expect(state.agents).toEqual([alpha])
  })

  test("represents load failure", () => {
    const state = reduceAgents(initialAgentState("token"), { type: "load-failure", error: loadError })
    expect(state.status).toBe("load-error")
    expect(state.error).toEqual(loadError)
  })

  test("selects the agent identity into the edit draft", () => {
    const loaded = reduceAgents(initialAgentState(), { type: "load-success", agents: [alpha], token: "token" })
    const state = reduceAgents(loaded, { type: "select", id: "alpha" })
    expect(state.selectedId).toBe("alpha")
    expect(state.mode).toBe("edit")
    expect(state.draft.name).toBe("Alpha")
  })

  test("starts a new-agent draft and defaults the first agent", () => {
    const loaded = reduceAgents(initialAgentState(), { type: "load-success", agents: [], token: "token" })
    expect(loaded.mode).toBe("create")
    expect(loaded.draft.default).toBe(true)
    expect(reduceAgents(loaded, { type: "patch-draft", patch: { id: "alpha" } }).draft.id).toBe("alpha")
  })

  test("creates and selects the saved agent", () => {
    const loaded = reduceAgents(initialAgentState(), { type: "load-success", agents: [], token: "token" })
    const state = reduceAgents(loaded, { type: "create-success", agent: alpha })
    expect(state.status).toBe("saved")
    expect(state.selectedId).toBe("alpha")
    expect(state.mode).toBe("edit")
    expect(state.agents).toEqual([alpha])
  })

  test("reflects default-agent demotion when an edit promotes another agent", () => {
    const loaded = reduceAgents(initialAgentState(), { type: "load-success", agents: [alpha, beta], token: "token" })
    const state = reduceAgents(loaded, { type: "save-success", agent: { ...beta, default: true } })
    expect(state.agents.find((agent) => agent.id === "alpha")?.default).toBe(false)
    expect(state.agents.find((agent) => agent.id === "beta")?.default).toBe(true)
  })

  test("keeps typed draft after save failure", () => {
    const loaded = reduceAgents(initialAgentState(), { type: "load-success", agents: [alpha], token: "token" })
    const editing = reduceAgents(loaded, { type: "select", id: "alpha" })
    const typed = reduceAgents(editing, { type: "patch-draft", patch: { name: "Typed name" } })
    const failed = reduceAgents(typed, { type: "save-failure", error: saveError })
    expect(failed.status).toBe("save-error")
    expect(failed.draft.name).toBe("Typed name")
  })

  test("deletes the selected agent and clears selection", () => {
    const loaded = reduceAgents(initialAgentState(), { type: "load-success", agents: [alpha, beta], token: "token" })
    const selected = reduceAgents(loaded, { type: "select", id: "beta" })
    const state = reduceAgents(selected, { type: "delete-success", id: "beta" })
    expect(state.selectedId).toBeNull()
    expect(state.mode).toBeNull()
    expect(state.agents).toEqual([alpha])
  })
})
