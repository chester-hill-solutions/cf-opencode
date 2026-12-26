import { dailyHeadroom } from "../src/blood/api-objective-authority"
import { describe, expect, test } from "bun:test"
import { branchScope } from "../src/branch-grant"
import { decideObjectiveAuthority as decide, type ObjectiveAuthorityInput, type ObjectiveGrant } from "../src/objective-authority"

// BranchWeave ca0fb8a docs/mvp-acceptance-criteria.md. These tests cover
// authorization only. S4 availability and S8 agent removal also use Worker
// tests. S2/3 cloud routing and S10 candidate selection remain out of scope.
const now = Date.parse("2026-01-01T00:00:00Z")
const actor = { tenantID: "pilot", agentID: "builder" }
const resource = {
  runID: "829aee5e-50fe-44f0-83c1-03d643850a9e", repository: "https://github.com/example/objective-pilot",
  baseBranch: "main", expectedBaseCommit: "a".repeat(40),
}
const limits = {
  subjectID: "owner", actor, objectiveID: "project", policyRevision: "v1", expiresAt: now + 60_000, revoked: false,
  budgetUSD: 0.3, audience: "objective",
}
const grant: ObjectiveGrant = {
  ...limits, id: "child", parentID: "parent", taskID: "task", slot: "contract", digest: "f".repeat(64),
  operations: ["claim", "recover", "dispatch", "cancel"],
}
async function fixture(): Promise<ObjectiveAuthorityInput> {
  const scope = await branchScope({
    ...resource, ...actor, slots: ["contract"], tokenSHA256: "b".repeat(64), expiresAt: new Date(now + 120_000).toISOString(),
  })
  return structuredClone({
    scope, actor, now, policyRevision: "v1", subjectID: "owner",
    parent: { ...limits, ...resource, id: "parent", slots: ["contract", "consumer"], operations: [...grant.operations, "publish"] },
    grant, intent: { objectiveID: "project", taskID: "task", grantID: "child", operation: "claim", slot: grant.slot,
      digest: grant.digest, audience: grant.audience },
    budget: { spentUSD: 0, reservedUSD: 0, requestedUSD: 0 },
  })
}

function target(x: ObjectiveAuthorityInput) {
  const branch = x.scope.branches[0]
  if (!branch) throw new Error("Expected branch")
  return branch
}

type Denial = [string, (value: ObjectiveAuthorityInput) => void, string]
const denials: Denial[] = [
  ["S5 parent expires", x => { x.parent.expiresAt = now }, "expired"],
  ["S5 child expires", x => { x.grant.expiresAt = now }, "expired"],
  ["S5 branch expires", x => { x.scope.expiresAt = new Date(now).toISOString() }, "branch_expired"],
  ["S8 parent revoked", x => { x.parent.revoked = true }, "parent_revoked"],
  ["S8 grant revoked", x => { x.grant.revoked = true }, "grant_revoked"],
  ["different workspace owner", x => { x.subjectID = "other" }, "subject_mismatch"],
  ["different child subject", x => { x.grant.subjectID = "other" }, "subject_mismatch"],
  ["agent swapped", x => { x.actor = { ...actor, agentID: "other" } }, "actor_mismatch"],
  ["tenant swapped", x => { x.grant.actor = { ...actor, tenantID: "other" } }, "actor_mismatch"],
  ["policy revoked", x => { x.policyRevision = "v2" }, "policy_changed"],
  ["different parent", x => { x.grant.parentID = "other" }, "grant_mismatch"],
  ["self delegation", x => { x.parent.id = x.grant.parentID = x.grant.id }, "grant_mismatch"],
  ["different objective", x => { x.intent.objectiveID = "other" }, "objective_mismatch"],
  ["different task", x => { x.intent.taskID = "other" }, "task_mismatch"],
  ["edited task", x => { x.intent.digest = "e".repeat(64) }, "task_mismatch"],
  ["different audience", x => { x.intent.audience = "other" }, "audience_mismatch"],
  ["longer expiry", x => { x.grant.expiresAt += 1 }, "limit_expanded"],
  ["higher cap", x => { x.grant.budgetUSD += 0.1 }, "limit_expanded"],
  ["extra unrequested capability", x => { x.grant.operations.push("accept") }, "operation_expanded"],
  ["absent operation", x => { x.intent.operation = "publish" }, "operation_denied"],
  ["parent slot withdrawn", x => { x.parent.slots = ["consumer"] }, "slot_denied"],
  ["sibling outside bearer", x => { x.grant.slot = x.intent.slot = "consumer" }, "slot_denied"],
  ["changed pin on same branch", x => { x.parent.expectedBaseCommit = "c".repeat(40) }, "resource_mismatch"],
  ["different repository", x => { x.parent.repository += "-copy" }, "resource_mismatch"],
  ["different base", x => { x.parent.baseBranch = "next" }, "resource_mismatch"],
  ["different run", x => { x.parent.runID = crypto.randomUUID() }, "resource_mismatch"],
  ["swapped key", x => { target(x).key += "x" }, "actor_mismatch"],
  ["swapped selection", x => { target(x).selection.workingBranch += "x" }, "resource_mismatch"],
  ["missing pin", x => { delete target(x).selection.expectedBaseCommit }, "invalid_input"],
  ["missing revocation", x => { Reflect.deleteProperty(x.parent, "revoked") }, "invalid_input"],
  ["caller supplied extra authority", x => { Object.assign(x.intent, { approved: true }) }, "invalid_input"],
  ["unknown cost", x => { x.budget.requestedUSD = Number.NaN }, "invalid_input"],
  ["negative reservation", x => { x.budget.reservedUSD = -1 }, "invalid_input"],
  ["zero dispatch", x => { x.intent.operation = "dispatch" }, "missing_bound"],
  ["underfunded dispatch", x => { x.intent.operation = "dispatch"; x.budget.requestedUSD = 0.01 }, "missing_bound"],
]

describe("objective authority", () => {
  test.each(denials)("%s", async (_name, mutate, reason) => {
    const x = await fixture()
    mutate(x)
    expect(await decide(x)).toMatchObject({ decision: "deny", reason })
  })

  test("checks the unique matching slot before parsing and preserves denial precedence", async () => {
    const x = await fixture()
    const selected = target(x)
    const sibling = { ...structuredClone(selected), slot: "consumer" }
    sibling.selection.repository = ""
    x.scope.branches.unshift(sibling)
    const allowed = await decide(x)
    expect(allowed.decision).toBe("allow")
    x.budget.requestedUSD = 1
    expect((await decide(x)).reason).toBe("budget_exhausted")
    selected.selection.repository = ""
    x.scope.branches.push(selected)
    expect(await decide(x)).toEqual({ ...allowed, decision: "deny", reason: "slot_denied" })
    x.scope.branches.pop()
    const key = selected.key
    selected.key = "other"
    expect((await decide(x)).reason).toBe("actor_mismatch")
    x.parent.revoked = true
    expect((await decide(x)).reason).toBe("parent_revoked")
    selected.key = key
    expect(await decide(x)).toEqual({ decision: "deny", reason: "invalid_input", fingerprint: null, policyRevision: null })
  })

  test("expiry precedes resource and slot failures; projection still runs first", async () => {
    const x = await fixture()
    x.scope.expiresAt = new Date(now).toISOString()
    x.scope.baseBranch = "other"
    target(x).slot = "consumer"
    expect((await decide(x)).reason).toBe("branch_expired")
    x.scope.expiresAt = new Date(now + 1).toISOString()
    expect((await decide(x)).reason).toBe("resource_mismatch")
    x.scope.expiresAt = new Date(now).toISOString()
    delete target(x).selection.expectedBaseCommit
    expect((await decide(x)).reason).toBe("invalid_input")
  })

  test("S1 local claim and S7 fresh recovery give deterministic credential-free evidence", async () => {
    const x = await fixture()
    x.parent.budgetUSD = x.grant.budgetUSD = 0
    expect((await decide(x)).decision).toBe("allow")
    x.intent.operation = "recover"
    const first = await decide(x)
    expect(first.decision).toBe("allow")
    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(first)).not.toContain(x.subjectID)
    x.now += 5
    expect(await decide(x)).toEqual(first)
    x.parent.revoked = true
    expect((await decide(x)).reason).toBe("parent_revoked")
  })

  test("S6 publication still requires review of the exact effect", async () => {
    const x = await fixture()
    x.intent.operation = "publish"
    x.grant.operations = ["publish"]
    const review = await decide(x)
    expect(review.decision).toBe("require_approval")
    x.intent.digest = "d".repeat(64)
    expect((await decide(x)).decision).toBe("deny")
    x.grant.digest = x.intent.digest
    expect((await decide(x)).fingerprint).not.toBe(review.fingerprint)
  })

  test("S9 holds and prior spend consume headroom. A hard zero never admits spend", async () => {
    const x = await fixture()
    x.intent.operation = "dispatch"
    x.budget = { spentUSD: 0.1, reservedUSD: 0.1, requestedUSD: 0.1 }
    expect((await decide(x)).decision).toBe("allow")
    x.budget.spentUSD += 0.00001
    expect((await decide(x)).reason).toBe("budget_exhausted")
    x.grant.budgetUSD = 0
    x.budget = { spentUSD: 0, reservedUSD: 0, requestedUSD: 0.1 }
    expect((await decide(x)).reason).toBe("budget_exhausted")
    x.intent.operation = "cancel"
    x.budget = { spentUSD: 1, reservedUSD: 1, requestedUSD: 0 }
    expect((await decide(x)).decision).toBe("allow")
  })
})

describe("live objective spending limits", () => {
  const today = new Date().toISOString().slice(0, 10)
  const totals = { date: today, admittedUSD: 0.1, historicalUsageUnreconciled: false }
  test("matches reservation rounding and checks reconciliation even without a cap", () => {
    expect(dailyHeadroom({ dailyBudgetUSD: 0.3 }, totals, 0.2)).toBeUndefined()
    expect(dailyHeadroom({ dailyBudgetUSD: 0.3 }, totals, 0.201)).toBe("budget_exhausted")
    expect(dailyHeadroom({ dailyBudgetUSD: 0 }, totals, 100)).toBeUndefined()
    for (const change of [{ date: "yesterday" }, { admittedUSD: Infinity }, { admittedUSD: -1 },
      { historicalUsageUnreconciled: true }, { historicalUsageUnreconciled: undefined }]) {
      expect(dailyHeadroom({ dailyBudgetUSD: 0 }, { ...totals, ...change }, 1)).toBe("budget_unavailable")
    }
  })
  test("invalid daily caps short-circuit usage getters", () => {
    const trap = { get date() { throw new Error("unexpected usage read") } }
    for (const dailyBudgetUSD of [NaN, Infinity, -1, "1", true, null, undefined]) {
      expect(dailyHeadroom({ dailyBudgetUSD }, trap, 1)).toBe("budget_unavailable")
    }
  })
})
