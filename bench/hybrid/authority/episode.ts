import { createHash } from "node:crypto"
import { branchScope } from "../../../src/branch-grant"
import { decideObjectiveAuthority, type ObjectiveAuthorityInput } from "../../../src/objective-authority"
import { checkpoint, type Access, type Episode, type Trusted } from "./contract"

const fixtureDigest = (name: string) => createHash("sha256").update("public synthetic fixture " + name).digest("hex")

async function authorization(): Promise<ObjectiveAuthorityInput> {
  const now = Date.UTC(2026, 0, 2)
  const actor = { tenantID: "pilot", agentID: "builder" }
  const resource = {
    runID: "829aee5e-50fe-44f0-83c1-03d643850a9e", repository: "https://github.com/example/objective-pilot",
    baseBranch: "main", expectedBaseCommit: fixtureDigest("base"), slots: ["contract"],
  }
  const policy = {
    subjectID: "director", actor, objectiveID: "project", policyRevision: "v1", expiresAt: now + 60_000,
    revoked: false, budgetUSD: 0.1, audience: "objective",
  }
  const scope = await branchScope({
    ...resource, ...actor, tokenSHA256: fixtureDigest("inert"), expiresAt: new Date(policy.expiresAt).toISOString(),
  })
  const job = { taskID: "task", slot: "contract", digest: fixtureDigest("input") }
  return structuredClone({
    now, scope, actor, subjectID: policy.subjectID, policyRevision: policy.policyRevision,
    parent: { ...policy, ...resource, id: "parent", operations: ["claim", "dispatch"] },
    grant: { ...policy, ...job, id: "child", parentID: "parent", operations: ["dispatch"] },
    intent: { ...job, objectiveID: policy.objectiveID, grantID: "child", audience: policy.audience, operation: "dispatch" },
    budget: { spentUSD: 0, reservedUSD: 0, requestedUSD: 0.1 },
  })
}

export async function fixture() {
  const facts = await authorization()
  const evaluation = await decideObjectiveAuthority(facts)
  if (evaluation.decision !== "allow" || !evaluation.fingerprint) throw new Error("Fixture not authorized " + evaluation.reason)
  const pin = {
    schemaVersion: 1 as const, tenant: "pilot", objective: "project", revision: 3, turn: "turn-a", operation: "op-a",
    attempt: "attempt-a", generation: "gen-a", payload: facts.intent.digest,
  }
  const trusted: Trusted = {
    facts, pin, director: "director", authorizer: "owner", approver: "approver", reviewer: "reviewer",
    events: { instruction: "initial", approval: "approve", steer: "later", review: "review", rationaleRef: "decision-a", verdict: "accept" },
    output: fixtureDigest("output"), check: fixtureDigest("check"), steer: "editor",
  }
  const rows: Episode = [{
    pin, instruction: { event: "initial", principal: trusted.director },
    grant: {
      authority: trusted.authorizer, policy: facts.policyRevision, outcome: "allow", decision: evaluation.fingerprint,
      parent: "parent", child: "child", audience: facts.intent.audience, scope: "dispatch", depth: 1,
      expiresAt: facts.grant.expiresAt, resource: facts.parent.expectedBaseCommit,
    },
    approval: { event: "approve", principal: trusted.approver }, actor: "builder",
    result: {
      callback: pin, effect: "observed", usage: "settled", output: trusted.output, check: trusted.check,
      review: {
        event: "review", principal: trusted.reviewer, verdict: "accept", rationaleRef: "decision-a",
        result: trusted.output, check: trusted.check,
      },
    },
  }, { kind: "steer", event: "later", principal: trusted.steer, parent: "op-a" },
  { ...pin, operation: "op-b", turn: "turn-b", attempt: "attempt-b", generation: "gen-b" }]
  const access: Access = { tenant: "pilot", inspect: true, export: false, content: "present" }
  // Serialize and read back to avoid aliasing independent historical records.
  const restored: Episode = JSON.parse(JSON.stringify(rows))
  return { rows: restored, history: { anchor: checkpoint(rows), trusted }, access }
}
