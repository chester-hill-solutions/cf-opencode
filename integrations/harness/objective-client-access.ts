import { Database } from "bun:sqlite"
import { createHash, createHmac, randomBytes } from "node:crypto"
import { lstatSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { z } from "zod"
import { branchGrant, branchScope } from "../../src/branch-grant"
import { constantTimeEqual } from "../../src/control-auth"
import { decideObjectiveAuthority, type ObjectiveParent } from "../../src/objective-authority"
import { prepareObjective } from "../../src/objective-plan"
import { objective, pilot, slots } from "./objective-spec"

export const profiles = z.enum(["pilot", "execution"])
const local = z.strictObject({
  id: z.uuid(), profile: profiles, planSHA256: z.string().regex(/^[a-f0-9]{64}$/),
  grant: branchGrant,
})
type Permission = z.infer<typeof local>
type Operation = "claim" | "recover" | "cancel"
const sha = (value: string) => createHash("sha256").update(value).digest("hex")
const owner = (file: string, directory = false) => {
  const info = lstatSync(file)
  if (!process.getuid || info.uid !== process.getuid() || (info.mode & 0o077) ||
    (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) throw new Error("Private owner access required.")
}

function read(directory: string, file: string) {
  owner(directory, true)
  const path = join(directory, file)
  owner(path)
  return readFileSync(path, "utf8")
}

/** CLI-only issuance for one trusted local owner. No credential travels through MCP. */
export async function issueObjectiveClient(home = homedir(), profile: z.infer<typeof profiles> = "pilot") {
  const plan = await prepareObjective(objective)
  const token = randomBytes(32).toString("hex")
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString()
  const permit = local.parse({
    id: crypto.randomUUID(), profile, planSHA256: plan.fingerprint,
    grant: { ...pilot, slots: [...slots], expiresAt, tokenSHA256: sha(token) },
  })
  const directory = mkdtempSync(join(home, ".aboiteau-objective-"))
  owner(directory, true)
  for (const [name, value] of [["client.token", token], ["grant.json", JSON.stringify(permit)], ["state.sqlite", ""]] as const) {
    writeFileSync(join(directory, name), value, { mode: 0o600, flag: "wx" })
  }
  // A missing or truncated journal must never turn an existing grant into a fresh invocation.
  const access = openObjectiveAccess(directory)
  const db = new Database(access.database, { readwrite: true, create: false, strict: true })
  try {
    db.exec("CREATE TABLE operation (id INTEGER PRIMARY KEY CHECK (id=1), data TEXT, seal TEXT)")
    db.query("INSERT INTO operation VALUES(1, ?, ?)").run("uninitialized", access.seal("uninitialized"))
  } finally { db.close() }
  return directory
}

function limits({ grant, id }: Permission) {
  const { subjectID, policyRevision, runID, repository, baseBranch, expectedBaseCommit, agentID, tenantID } = objective
  const parent: ObjectiveParent = {
    subjectID, policyRevision, actor: { agentID, tenantID }, id, runID, objectiveID: runID, repository, baseBranch,
    expectedBaseCommit, slots: [...slots], operations: ["claim", "recover", "cancel"], expiresAt: Date.parse(grant.expiresAt),
    revoked: false, audience: "local-harness", budgetUSD: 0,
  }
  return parent
}

async function authorize(permit: Permission, operation: Operation) {
  const plan = await prepareObjective(objective)
  const scope = await branchScope(permit.grant)
  if (plan.fingerprint !== permit.planSHA256 || scope.branches.length !== slots.length) throw new Error("Scope changed.")
  const parent = limits(permit)
  const { id, operations, expiresAt, revoked, budgetUSD } = parent
  const { actor, subjectID, audience, objectiveID, policyRevision } = parent
  for (const slot of slots) {
    const { digest } = plan.tasks[slot]
    const intent = { slot, operation, objectiveID, taskID: slot, grantID: slot, audience, digest }
    const decision = await decideObjectiveAuthority({
      actor, subjectID, policyRevision, now: Date.now(), parent, scope, intent,
      grant: { actor, subjectID, audience, objectiveID, policyRevision, operations, expiresAt, revoked, budgetUSD,
        id: slot, taskID: slot, parentID: id, slot, digest },
      budget: { spentUSD: 0, reservedUSD: 0, requestedUSD: 0 },
    })
    if (decision.decision !== "allow") throw new Error("Objective not authorized.")
  }
}

export function openObjectiveAccess(directory: string) {
  if (!isAbsolute(directory)) throw new Error("Use the private directory from init.")
  const token = read(directory, "client.token")
  const manifest = read(directory, "grant.json")
  const permit = local.parse(JSON.parse(manifest))
  const database = join(directory, "state.sqlite")
  function check() {
    owner(database)
    if (!/^[a-f0-9]{64}$/.test(token) || !constantTimeEqual(sha(token), permit.grant.tokenSHA256) ||
      !constantTimeEqual(read(directory, "client.token"), token) || read(directory, "grant.json") !== manifest ||
      Date.parse(permit.grant.expiresAt) <= Date.now()) throw new Error("Local access expired or revoked.")
  }
  check()
  return {
    database, id: permit.id, profile: permit.profile, planSHA256: permit.planSHA256,
    check,
    revoke: () => { check(); unlinkSync(join(directory, "grant.json")) },
    require: async (operation: Operation) => { check(); await authorize(permit, operation); check() },
    seal: (data: string) => createHmac("sha256", token).update(manifest).update(data).digest("hex"),
  }
}

export type ObjectiveAccess = ReturnType<typeof openObjectiveAccess>
