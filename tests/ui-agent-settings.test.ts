import { expect, test } from "bun:test"
import type { AgentPreferences } from "../src/agent-preferences"
import { internetDraft, internetError, internetPatch, previewHost, validInternet } from "../web/settings/internet-draft"
import { initialSettingsState, isDirty, reduceSettings } from "../web/settings/machine"
import { modelOptions } from "../web/settings/model-options"
import { invalidPolicy, policyDraft, policyPatch } from "../web/settings/policy-draft"

const agent: AgentPreferences = {
  workspaceRepo: "", workspaceBranch: "main", model: "provider/org/base", pollSeconds: 2, streaming: true, version: 1,
  dailyBudgetUSD: 8, maxContainers: 2, permissions: { allow: ["pwd"], ask: ["list", "inspect"], deny: ["delete"] },
  policyBounds: {
    dailyBudgetUSD: 10, maxContainers: 3, permissions: { allow: ["pwd"], ask: ["inspect"], deny: ["delete"] },
    mandatoryDeny: ["blocked"],
  },
}

test("owners edit their patterns without rewriting mandatory rules or touching policy during an unrelated save", () => {
  const draft = policyDraft(agent)
  expect(draft.ask).toBe("list")
  expect(draft.deny).toBe("")
  expect(policyPatch(draft, agent)).toEqual({})
  const changes = { ...draft, ask: "lint\n\ncheck", deny: "remove", maxContainers: "1" }
  expect(invalidPolicy(changes, agent)).toBeUndefined()
  expect(policyPatch(changes, agent)).toEqual({ policy: {
    dailyBudgetUSD: 8, maxContainers: 1, permissions: { allow: ["pwd"], ask: ["lint", "check", "inspect"], deny: ["remove", "delete"] },
  } })
  expect(policyPatch(changes, { ...agent, policyBounds: undefined })).toEqual({})
})

test("operator ceilings, pattern restrictions and list sizes surface against the offending field", () => {
  const draft = policyDraft(agent)
  for (const [field, value] of [
    ["dailyBudgetUSD", "0"], ["dailyBudgetUSD", "11"], ["maxContainers", "4"], ["maxContainers", "2.5"],
    ["allow", "other"], ["deny", "invalid\tcommand"], ["ask", "list\nlist"], ["deny", "x".repeat(201)],
    ["deny", Array.from({ length: 200 }, (_, i) => "pattern-" + i).join("\n")],
  ] as const) {
    expect(invalidPolicy({ ...draft, [field]: value }, agent)?.field).toBe(field)
  }
})

test("the dial uses enabled variants in order and preserves unknown and standalone references", () => {
  const base = { id: "org/base", name: "Base", providerID: "provider", enabled: true }
  const options = modelOptions(["#max", "#high", "#preview", "#low", "", "#none"].map(suffix => ({
    ...base, ref: agent.model + suffix, enabled: suffix !== "#low",
  })))
  expect(options.map(option => option.ref).sort()).toEqual([agent.model, agent.model + "#preview"])
  expect(options.find(option => option.ref === agent.model)?.efforts.map(option => option.label))
    .toEqual(["Default", "None", "High", "Max"])
  expect(modelOptions([{ ...base, ref: agent.model + "#high" }])[0]?.ref).toBe(agent.model + "#high")
})

test("unsupported and untouched internet settings never enter unrelated writes", () => {
  const policy = { mode: "filtered" as const, hosts: ["api\\.example\\.com"] }
  const supported = { ...agent, internet: policy }
  const draft = internetDraft(supported)
  expect(validInternet(agent)).toBe(true)
  expect(validInternet(supported)).toBe(true)
  expect(validInternet({ ...agent, internetBounds: { ...policy, hosts: [] } })).toBe(false)
  expect(internetPatch(draft, agent)).toEqual({})
  expect(internetPatch(draft, supported)).toEqual({})
  for (const internetMode of ["on", "off"] as const) {
    expect(internetPatch({ ...draft, internetMode }, supported)).toEqual({ internet: { mode: internetMode, hosts: [] } })
  }
})

test("the destination preview applies exact normalized host matching and the operator ceiling", () => {
  const draft = { internetMode: "filtered" as const, internetHosts: " API\\.EXAMPLE\\.COM\r\n\nother\\.example\\.org" }
  const ceiling = { mode: "filtered" as const, hosts: ["[a-z0-9-]+\\.example\\.com"] }
  const saved = { ...agent, internet: { mode: "on" as const, hosts: [] } }
  expect(internetPatch(draft, saved)).toEqual({ internet: { mode: "filtered", hosts: ["api\\.example\\.com", "other\\.example\\.org"] } })
  expect(previewHost(draft, "API.Example.COM.", ceiling)).toBe("allowed")
  expect(previewHost(draft, "other.example.org", ceiling)).toBe("blocked")
  expect(previewHost(draft, "api.example.com.evil.org")).toBe("blocked")
  expect(previewHost(internetDraft(saved), "other.example.org", ceiling)).toBe("blocked")
  for (const input of ["localhost", "127.0.0.1", "private.internal", "https://api.example.com", "api.example.com:443"]) {
    expect(previewHost(draft, input)).toBe("invalid-host")
  }
  const invalid = { ...draft, internetHosts: "(a+)+" }
  expect(internetError(invalid)).toBeDefined()
  expect(previewHost(invalid, "api.example.com")).toBe("invalid-policy")
  expect(() => internetPatch(invalid, saved)).toThrow()
})

test("internet drafts survive failed saves, ignore hidden rules and discard to the saved value", () => {
  const settings = { ...agent, internet: { mode: "off" as const, hosts: [] } }
  const ready = reduceSettings(initialSettingsState(), { type: "load-success", settings, token: "test" })
  const patch = { internetMode: "filtered" as const, internetHosts: "api\\.example\\.com" }
  const edited = reduceSettings(ready, { type: "patch-draft", patch })
  const failed = reduceSettings(edited, { type: "save-failure", error: { scope: "save", message: "retry", offline: true } })
  expect(failed.draft).toMatchObject(patch)
  expect(isDirty(failed)).toBe(true)
  const hidden = reduceSettings(failed, { type: "patch-draft", patch: { internetMode: "off" } })
  expect(isDirty(hidden)).toBe(false)
  expect(internetPatch(hidden.draft, settings)).toEqual({})
  expect(reduceSettings(failed, { type: "discard" }).draft).toEqual(ready.draft)
})
