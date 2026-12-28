import { expect, test } from "bun:test"
import { backend } from "../src/blood/backend"
import { GITHUB_REVIEW_PREVIEW_PATH } from "../src/github-review-preview-contract"

function checkGate(enabled: boolean, dedicated: string | undefined, fallback: string | undefined, supplied: string) {
  const reads: string[] = []
  const gate = backend.mcpGate(enabled, () => {
    reads.push("own")
    return dedicated
  }, () => {
    reads.push("shared")
    return fallback
  }, token => {
    reads.push("header")
    return supplied === token
  })
  const token = dedicated ?? fallback
  expect(gate.action === "reply" ? gate.status : gate.action)
    .toBe(!enabled ? "disabled" : !token ? 503 : supplied !== token ? 401 : "serve")
  expect(reads).toEqual(enabled ? ["own", ...(dedicated === undefined ? ["shared"] : []), ...(token ? ["header"] : [])] : [])
}

test("MCP bearer precedence and lazy host reads match the connector", () => {
  for (const enabled of [false, true]) for (const dedicated of [undefined, "", "own"]) {
    for (const fallback of [undefined, "", "shared"]) {
      ;["own", "shared", ""].forEach(supplied => checkGate(enabled, dedicated, fallback, supplied))
    }
  }
})

test("MCP routes and ordered answer fields match the caller contract", () => {
  expect(backend.mcpTool("preview_github_review")).toEqual({ path: GITHUB_REVIEW_PREVIEW_PATH, method: "POST", body: "input" })
  expect(backend.mcpTool("submit")).toEqual({ path: "/message", method: "POST", body: "input" })
  expect(backend.mcpTool("questions")).toEqual({ path: "/questions", method: "GET", body: "none" })
  expect(backend.mcpTool("status")).toEqual({ path: "/turns/", method: "GET", body: "none" })
  expect(backend.mcpTool("read")).toEqual({ path: "/turns/", suffix: "/reply", method: "GET", body: "none" })
  expect(backend.mcpTool("cancel")).toEqual({ path: "/turns/", suffix: "/cancel", method: "POST", body: "empty" })
  for (const decision of [undefined, "reject", "always", "once", "allow_repository_inspection", "use_repository_tools"]) {
    for (const message of [undefined, "", " ", "deny"]) {
      const plan = backend.mcpAnswer(decision, Boolean(message))
      const fields: typeof plan.fields = decision ? ["decision", ...(decision === "reject" && message ? ["message" as const] : [])] : ["answer"]
      expect(plan).toEqual({ method: "POST", path: "/questions/", body: "fields", fields: [...fields, "turnID"] })
    }
  }
})

test("MCP wait never reads the clock when ready", () => {
  for (const timeoutSeconds of [undefined, 1, 22, 45]) {
    expect(backend.mcpWait(timeoutSeconds)).toEqual({
      method: "GET", path: "/turns/", body: "none", timeoutMs: (timeoutSeconds ?? 45) * 1000,
    })
  }
  for (const state of [undefined, "running", "completed", "failed", "cancelled", "unknown", "queued"]) {
    for (const attention of [false, true]) for (const expired of [false, true]) {
      const ready = backend.waitCanReturn({ state, attention })
      let read = false
      const poll = backend.mcpPoll(state, attention, () => {
        read = true
        return expired
      })
      expect(read).toBe(!ready)
      expect(poll).toEqual(ready ? { timedOut: false } : expired ? { timedOut: true } : { delayMs: 1000 })
    }
  }
})

test("MCP missing poll JSON stays raw and errors take precedence", () => {
  expect(backend.mcpResult(false, false, true, false)).toEqual({ action: "error", fallback: "request_failed" })
  expect(backend.mcpResult(true, false, false, true)).toEqual({ action: "raw" })
  expect(backend.mcpResult(true, false, true, false)).toEqual({ action: "default", value: { ok: true } })
  expect(backend.mcpResult(true, true, true, false)).toEqual({ action: "receipt" })
})

test("MCP submit receipts retain extension order without prototype fields", () => {
  const payload = JSON.parse('{"extra":1,"turn":{"seen":true,"state":"queued","id":"id","__proto__":2},"__proto__":3}')
  expect(JSON.stringify(backend.mcpReceipt(payload))).toBe('{"turn":{"id":"id","state":"queued","seen":true},"extra":1}')
  for (const value of [null, [], {}, { turn: null }, { turn: { id: 1, state: "" } }, { turn: { id: "" } }]) {
    expect(backend.mcpReceipt(value)).toBeUndefined()
  }
})
