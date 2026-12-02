import { describe, expect, test } from "bun:test"
import { agentToolToken } from "../src/agent-tool-token"
import { agentToolEnvironment } from "../src/agent-tool-config"

const env = {
  AGENT_TOOLS_ORIGIN: "https://aboiteau.example",
  AGENT_TOOLS_CONVERSATIONS: "ticket-intake, backlog-sweep",
}

describe("agent tool environment", () => {
  test("exposes a scoped token only to a listed conversation", () => {
    const result = agentToolEnvironment(env, "ticket-intake", "control-secret")
    expect(result).toEqual({
      ABOITEAU_ORIGIN: "https://aboiteau.example",
      ABOITEAU_CONVERSATION: "ticket-intake",
      ABOITEAU_TOOL_TOKEN: agentToolToken("control-secret"),
    })
    expect(result.ABOITEAU_TOOL_TOKEN).not.toBe("control-secret")
  })

  test("stays empty for an unlisted conversation, a missing token, or a bad origin", () => {
    expect(agentToolEnvironment(env, "other", "control-secret")).toEqual({})
    expect(agentToolEnvironment(env, "ticket-intake", undefined)).toEqual({})
    expect(agentToolEnvironment({ ...env, AGENT_TOOLS_ORIGIN: "http://insecure" }, "ticket-intake", "control-secret")).toEqual({})
    expect(agentToolEnvironment({ ...env, AGENT_TOOLS_CONVERSATIONS: undefined }, "ticket-intake", "control-secret")).toEqual({})
  })

  test("derives a stable, control-token-specific value", () => {
    expect(agentToolToken("a")).toBe(agentToolToken("a"))
    expect(agentToolToken("a")).not.toBe(agentToolToken("b"))
    expect(agentToolToken("a")).toMatch(/^[a-f0-9]{64}$/)
  })
})
