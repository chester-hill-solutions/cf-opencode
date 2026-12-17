import { env } from "cloudflare:test"
import { expect } from "vitest"
import { sha256Hex } from "../../src/control-auth"
import { sourceCheckpointSHA256 } from "../../src/workspace-source-checkpoint"
import { readApprovedRepositoryResult, readApprovedRepositorySource, recoveryContext,
  type RecoveryHost, type RecoveryRequest } from "../../src/provider-channel/repository-admission"
import type { RepositoryHost } from "../../src/provider-channel/repository-broker-authority"
import type { RepositorySourceSnapshot } from "../../src/provider-channel/repository-source-snapshot"
import { finalizeRepositoryResult, type RepositoryProof, type RepositoryCheck } from "../../src/provider-channel/repository-result"
import { db } from "./repository-runtime"

const denied = /Repository broker unavailable/
const digest = (value: unknown) => sha256Hex(JSON.stringify(value))

declare const __REPOSITORY_LOOPBACK__: string
const bridge = globalThis.fetch.bind(globalThis)
export async function exchange<T>(command: object) {
  const reply = await bridge(__REPOSITORY_LOOPBACK__, { method: "POST", redirect: "manual", body: JSON.stringify(command) })
  if (!reply.ok) throw new Error("Local OpenCode failed")
  return reply.json<T>()
}

export type Selection = { operationID: string; parentRevision: string; revisionID: string }
export type Joined = { selection: Selection; snapshot: RepositorySourceSnapshot }
export const joinKey = "fixture:stow-selection:v1"

// Interrupt either just before the transaction commits or after it commits,
// before the caller learns whether it was applied.
export async function interrupt(host: RepositoryHost, { proof, check, join }: {
  proof: RepositoryProof; check: RepositoryCheck; join: Joined
}, commit: boolean) {
  let reached = false
  let observed: string | undefined
  const storage: RepositoryHost["storage"] = {
    get: key => host.storage.get(key),
    transaction: async fn => {
      const result = await host.storage.transaction(async txn => {
        const value = await fn(txn)
        // Test-only witness in the same transaction as the real result.
        // It records the host's selection, never a new approval.
        expect(await txn.get(joinKey)).toBeUndefined()
        await txn.put(joinKey, join)
        if (!commit) {
          reached = true
          throw new Error("Interrupted write")
        }
        return value
      })
      observed = await digest(result)
      reached = true
      throw new Error("Lost acknowledgement")
    },
  }
  await expect(finalizeRepositoryResult({ ...host, storage }, proof, check)).rejects.toThrow()
  expect(reached).toBe(true)
  return observed
}

export async function readSelection(host: RecoveryHost, identity: RecoveryRequest) {
  // Resolve the conversation through the live claimed approval, never a
  // caller-supplied storage key, grant, candidate or latest workspace HEAD.
  const { approval, storage, confirm } = await recoveryContext(host, identity)
  const join = await storage.get<Joined>(joinKey)
  if (!join) throw new Error("Missing original workspace selection")
  const source = await readApprovedRepositorySource(env, identity)
  expect(source).toMatchObject({ historical: false, snapshot: join.snapshot })
  expect(await sourceCheckpointSHA256(source.patch)).toBe(join.snapshot.patch)
  expect(join.snapshot).toMatchObject({
    approvalSHA256: await digest(approval), objectiveID: identity.objectiveID, turnID: approval.turnID,
    criteria: approval.criteriaSHA256, objectiveRevision: approval.objectiveRevision,
  })
  expect(join.selection.operationID).toBe(approval.turnID + ":patch_contract")
  const recovered = await exchange<Selection & {
    head: string; recoveryWrites: number; check: { pass: boolean; checker: string }
  }>({ recover: { ...join, patch: btoa(String.fromCharCode(...source.patch)) } })
  expect(await confirm()).toBe(approval.objectiveRevision)
  expect(recovered).toMatchObject({ ...join.selection, recoveryWrites: 0 })
  return { ...recovered, snapshot: join.snapshot }
}

export async function verifyJoined(host: RecoveryHost, identity: RecoveryRequest, result: Awaited<ReturnType<typeof readApprovedRepositoryResult>>, later: string) {
  const original = await readSelection(host, identity)
  expect(original.head).toBe(later)
  expect(original.revisionID).not.toBe(later)
  const { objectiveID, objectiveRevision, turnID, assignment, criteria, base, tree, workspace, patch } = original.snapshot
  expect(result).toMatchObject({ objectiveID, objectiveRevision, turnID, assignment, criteria, base, tree, workspace, patch })
  expect(original.check).toEqual({ checker: result.checker, pass: result.check === "passed" })
  expect(await readSelection(host, identity)).toEqual(original)
  await expect(readSelection(host, { ...identity, userID: "other" })).rejects.toThrow(denied)
  await db.prepare('UPDATE "user" SET email_verified=0 WHERE id=?').bind(identity.userID).run()
  try {
    await expect(readSelection(host, identity)).rejects.toThrow(denied)
  } finally {
    await db.prepare('UPDATE "user" SET email_verified=1 WHERE id=?').bind(identity.userID).run()
  }
}
