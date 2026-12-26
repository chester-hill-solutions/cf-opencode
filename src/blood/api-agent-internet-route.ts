import { callJson, wasm } from "./runtime.js"

type Reply = { action: "reply"; status: number; body: { error: string } | null }
type View = { action: "view" }

function plan<T>(input: Record<string, unknown>): T {
  return callJson(input, wasm.agent_internet_route)
}

export const agentInternetBackend = {
  internetBoundsGate(agent: boolean, method?: string): Reply | View | { action: "read" } {
    return plan({ step: "gate", agent, valid: true, method })
  },
  internetBoundsValidate(body: Record<string, unknown> | null): Reply | { action: "compare" } {
    const keys = body ? Object.keys(body).length : 0
    const expected = body?.expectedVersion
    return plan({ step: "validate", keys, expected: typeof expected === "number" ? expected : null })
  },
  internetBoundsCompare(version: number, expected: unknown): Reply | { action: "parse" } {
    return plan({ step: "compare", version: typeof version === "number" ? version : null, expected })
  },
  internetBoundsInvalid(error: string): Reply {
    return plan({ step: "policy", error })
  },
  internetBoundsFinish(same: boolean): View | { action: "save" } {
    return plan({ step: "finish", same })
  },
  internetBoundsIncrement(version: number): { action: "save"; version: number } {
    return plan({ step: "increment", version })
  },
  internetOperator(method: string): Reply | { action: "lookup" } {
    return plan({ step: "operator", method })
  },
  internetAccess(member: boolean, bound: boolean): Reply | { action: "connect" } {
    return plan({ step: "access", member, bound })
  },
  internetDispatch(method: string): { action: "get" } | { action: "read"; maxBytes: number; timeoutMs: number } {
    return plan({ step: "dispatch", method })
  },
  internetForward(truthy: boolean): Reply | { action: "put" } {
    return plan({ step: "forward", truthy })
  },
}
