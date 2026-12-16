import { describe, expect, test } from "bun:test"
import {
  browserConversationDenied, csrfRefused, extendedDocumentedResiduals, preferenceUpdateBody,
  providerTenantKeyDenied, r2PrefixOnly, sessionBindingDenied,
} from "./r1-9-extended-helpers"
import type { HttpResult } from "./http"

function result(status: number, body: unknown): HttpResult {
  return { status, ok: status >= 200 && status < 300, json: body, text: JSON.stringify(body), headers: {}, latencyMs: 1, attempts: 1 }
}

describe("R1-9 extended product-surface helpers", () => {
  test("builds the full real preferences update body from a GET snapshot", () => {
    const view = {
      workspaceRepo: "https://github.com/example/repo", workspaceBranch: "main",
      model: "opencode/deepseek-v4.1-flash", pollSeconds: 5, streaming: true, version: 3,
    }
    expect(preferenceUpdateBody(view, "g1q-run-a1-pref")).toEqual({
      workspaceRepo: "https://github.com/example/repo", workspaceBranch: "g1q-run-a1-pref",
      model: "opencode/deepseek-v4.1-flash", pollSeconds: 5, streaming: true, expectedVersion: 3,
    })
    expect(preferenceUpdateBody({ version: 3 }, "branch")).toBeUndefined()
    expect(preferenceUpdateBody(undefined, "branch")).toBeUndefined()
  })

  test("recognises real product CSRF and browser/session denial shapes", () => {
    expect(csrfRefused(result(403, { error: "invalid csrf token" }))).toBe(true)
    expect(csrfRefused(result(403, { error: "cross-origin request refused" }))).toBe(true)
    expect(csrfRefused(result(403, { code: "csrf_denied", error: "csrf required" }))).toBe(true)
    expect(csrfRefused(result(403, { error: "other" }))).toBe(false)
    expect(csrfRefused(result(401, { error: "invalid csrf token" }))).toBe(false)

    expect(browserConversationDenied(result(403, { error: "workspace access denied" }))).toBe(true)
    expect(browserConversationDenied(result(403, { code: "conversation_scope_denied" }))).toBe(true)
    expect(browserConversationDenied(result(403, { error: "invalid csrf token" }))).toBe(false)

    expect(sessionBindingDenied(result(403, { error: "session is bound to another tenant" }))).toBe(true)
    expect(sessionBindingDenied(result(403, { error: "Agent unavailable" }))).toBe(true)
    expect(sessionBindingDenied(result(401, { error: "Agent unavailable" }))).toBe(false)
    expect(providerTenantKeyDenied(result(404, { error: "not found" }))).toBe(true)
    expect(providerTenantKeyDenied(result(401, { error: "unauthorized" }))).toBe(false)
  })

  test("checks R2 prefixes and labels offline-seam versus deployed residuals", () => {
    expect(r2PrefixOnly(["workspaces/b/one", "workspaces/b/two"], "workspaces/b/")).toBe(true)
    expect(r2PrefixOnly(["workspaces/b/one", "workspaces/a/two"], "workspaces/b/")).toBe(false)
    const offline = extendedDocumentedResiduals({ hasFaultSeam: true }).join(" ")
    const deployed = extendedDocumentedResiduals({ hasFaultSeam: false }).join(" ")
    expect(offline).toContain("explicitly offline injected platform fault seam")
    expect(deployed).toContain("separate disposable deployment variant")
    for (const text of [offline, deployed]) {
      expect(text).toContain("Provider connection ciphertext-at-rest")
      expect(text).toContain("account-seed write/read/injection")
      expect(text).toContain("resolver outage probes")
    }
  })
})
