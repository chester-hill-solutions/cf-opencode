import { env } from "cloudflare:test"
import { expect, vi } from "vitest"
import * as admission from "../../src/provider-channel/repository-admission"
import { sha256Hex } from "../../src/control-auth"
import type { RecoveryRequest } from "../../src/provider-channel/repository-admission"
import { readRepositoryContinuity, type RepositorySelection as Selection } from "../../src/provider-channel/repository-continuity"
import type { RepositoryResult } from "../../src/provider-channel/repository-result"
import type { RepositoryHost } from "../../src/provider-channel/repository-broker-authority"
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

export type { Selection }

// Interrupt either just before the transaction commits or after it commits,
// before the caller learns whether it was applied.
export async function interrupt(host: RepositoryHost, { proof, check, join }: {
  proof: RepositoryProof; check: RepositoryCheck; join: Selection
}, commit: boolean) {
  let reached = false
  let observed: string | undefined
  const storage: RepositoryHost["storage"] = {
    get: key => host.storage.get(key),
    transaction: async fn => {
      const result = await host.storage.transaction(async txn => {
        const value = await fn(txn)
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
  await expect(finalizeRepositoryResult({ ...host, storage }, proof, check, join)).rejects.toThrow()
  expect(reached).toBe(true)
  return observed
}

type Observation = Selection & {
  head: string; recoveryWrites: number; status: "committed"; check: { pass: boolean; checker: string }
}

export async function readSelection(identity: RecoveryRequest, during?: (value: Observation, patch: Uint8Array) => Promise<void>) {
  let head = ""
  const receipt = await readRepositoryContinuity(env, identity, async ({ selection, snapshot, binding, patch, identity: verified }) => {
    const observed = await exchange<Observation>({ recover: {
      identity: verified, binding, selection, snapshot, patch: btoa(String.fromCharCode(...patch)),
    } })
    expect(observed.recoveryWrites).toBe(0)
    head = observed.head
    await during?.(observed, patch)
    return observed
  })
  return { ...receipt, head }
}

export async function verifyJoined(identity: RecoveryRequest, result: RepositoryResult, later: string) {
  const observations: { observed: Observation; patch: Uint8Array }[] = []
  const original = await readSelection(identity, async (observed, patch) => { observations.push({ observed, patch }) })
  const [recovered] = observations
  if (!recovered) throw new Error("Missing reconstruction")
  const { observed } = recovered
  // Keep the real patch and selected operation, but substitute the approval
  // on the source RPC response. Refuse before giving bytes to the host.
  const source = await admission.readApprovedRepositorySource(env, identity)
  const changed = { ...source.snapshot, approvalSHA256: await digest("another approval") }
  const rpc = vi.spyOn(admission, "readApprovedRepositorySource").mockResolvedValueOnce({ ...source, snapshot: changed })
  const reconstruct = vi.fn(async () => observed)
  try {
    await expect(readRepositoryContinuity(env, identity, reconstruct)).rejects.toThrow(denied)
    expect(reconstruct).not.toHaveBeenCalled()
  } finally {
    rpc.mockRestore()
  }
  for (const change of [
    { status: "unknown" as const }, { revisionID: later }, { parentRevision: later },
    { operationID: "other" }, { check: { ...observed.check, pass: !observed.check.pass } },
  ]) {
    await expect(readRepositoryContinuity(env, identity, async () => ({ ...observed, ...change }))).rejects.toThrow(denied)
  }
  expect(original).toEqual({ schemaVersion: 1, result, selection: result.recordedSelection, head: later })
  expect(original.selection.revisionID).not.toBe(later)
  expect(await readSelection(identity)).toEqual(original)
  await expect(readSelection({ ...identity, userID: "other" })).rejects.toThrow(denied)
  const revoke = async () => {
    await db.prepare('UPDATE "user" SET email_verified=0 WHERE id=?').bind(identity.userID).run()
  }
  try {
    await expect(readSelection(identity, revoke)).rejects.toThrow(denied)
    await expect(readSelection(identity)).rejects.toThrow(denied)
  } finally {
    await db.prepare('UPDATE "user" SET email_verified=1 WHERE id=?').bind(identity.userID).run()
  }
  return recovered.patch
}
