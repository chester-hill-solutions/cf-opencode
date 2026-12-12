import { expect, test } from "bun:test"
import type { AgentPreferences } from "../src/agent-preferences"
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
