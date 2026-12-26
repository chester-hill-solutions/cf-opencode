import { describe, expect, it } from "vitest"
import { OperatorNativeCheckGrants, OPERATOR_NATIVE_CHECK_SCOPE } from "../src/conversation/native-check-grants"
import { NATIVE_CHECK_WRITE_SCOPE, parseNativeCheckGrant } from "../src/conversation/requests"
import type { WorkspaceCheckTurnOwner } from "../src/conversation/workspace-checks"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { existingTurnKey, newTurn, turnDigest } from "../src/turns"
import type { ConversationState } from "../src/state"

const id = () => crypto.randomUUID()

function repository(bindingID = id()): WorkspaceRepositoryReceipt {
  return { schemaVersion: 1, repository: "https://github.com/example/repo", baseBranch: "main", workingBranch: "task/check",
    bindingID, status: "bound", baseCommit: "a".repeat(40) }
}

interface TestStorage {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
  transaction<T>(task: (tx: TestStorage) => Promise<T>): Promise<T>
}

function fixture() {
  const conversationID = "conversation-grant-fixture", turnID = `turn_${id()}`, sessionID = "ses_grant_fixture"
  const operationID = id(), revisionID = id(), requestID = id(), idempotencyKey = "native-check:fixture:1"
  const binding = repository()
  let now = 1000
  const state: Record<string, unknown> = {
    phase: "idle", turnID, turns: [{ id: turnID, state: "accepted" }],
    turnKeys: { [idempotencyKey]: { turnID, at: Date.now() } }, workspaceRepository: binding,
  }
  const values = new Map<string, unknown>()
  const storage: TestStorage = {
    async get<T>(key: string) { return values.get(key) as T | undefined },
    async put<T>(key: string, value: T) { values.set(key, value) },
    async transaction<T>(task: (tx: typeof storage) => Promise<T>) { return task(storage) },
  }
  const store = { async get() { return state } }
  const source = {
    async head() { return { revisionID, commit: "b".repeat(40), tree: "c".repeat(40) } },
    async snapshot() { throw new Error("unused") },
  }
  const config = { collectorID: id(), imageID: "sha256:" + "a".repeat(64), timeoutMs: 1000, platform: "linux/amd64" as const }
  const runtime: { generation: string | undefined } = { generation: undefined }
  const grants = new OperatorNativeCheckGrants({ generation: () => runtime.generation, config: () => config, conversationID, storage: storage as never, store: store as never,
    checks: { async assertTurnOwner() {} } as never, source, writeAvailable: true, now: () => now })
  const owner: WorkspaceCheckTurnOwner = { turnID, sessionID, operationID, revisionID }
  return { grants, runtime, config, state, storage, values, binding, turnID, owner, requestID, idempotencyKey, revisionID,
    activate: () => {
      state.phase = "running"
      state.sessionID = sessionID
      state.budgetReservation = { reservationID: operationID, dispatched: true }
      state.turns = [{ id: turnID, sessionID, reservationID: operationID, state: "dispatched" }]
    },
    advanceTime: (ms: number) => { now += ms } }
}

describe("operator-issued native check grants", () => {
  it("includes authority scope in idempotency identity", async () => {
    const base = { text: "edit then test", delivery: "queue" }
    const plain = await turnDigest(base)
    const granted = await turnDigest({ ...base, nativeCheckGrant: OPERATOR_NATIVE_CHECK_SCOPE })
    expect(granted).not.toBe(plain)
    expect(await turnDigest({ ...base, nativeCheckGrant: OPERATOR_NATIVE_CHECK_SCOPE })).toBe(granted)
    const turn = newTurn({ delivery: "queue", digest: plain, state: "accepted" })
    const state = { phase: "idle", turnID: turn.id, turns: [turn], turnKeys: { admission: { turnID: turn.id, digest: plain, at: Date.now() } } } as unknown as ConversationState
    expect(existingTurnKey(state, "admission", plain)).toMatchObject({ kind: "replayed", turn: { id: turn.id } })
    expect(existingTurnKey(state, "admission", granted)).toMatchObject({ kind: "conflict", turnID: turn.id })
    state.turnKeys = { admission: { turnID: turn.id, digest: granted, at: Date.now() } }
    expect(existingTurnKey(state, "admission", plain)).toMatchObject({ kind: "conflict", turnID: turn.id })
  })

  it("reserves an exact admission and pins one edited current input on first use", async () => {
    const value = fixture()
    expect(await value.grants.hasAdmissionGrant(value.turnID, value.idempotencyKey, OPERATOR_NATIVE_CHECK_SCOPE)).toBe(false)
    await value.grants.reserveAdmission(value.turnID, value.idempotencyKey, OPERATOR_NATIVE_CHECK_SCOPE)
    expect(await value.grants.hasAdmissionGrant(value.turnID, value.idempotencyKey, OPERATOR_NATIVE_CHECK_SCOPE)).toBe(true)
    const stored = [...value.values.values()][0] as { scope: string; turnID: string; idempotencyKey: string; binding: WorkspaceRepositoryReceipt }
    expect(stored).toMatchObject({ scope: OPERATOR_NATIVE_CHECK_SCOPE, turnID: value.turnID, idempotencyKey: value.idempotencyKey,
      binding: { bindingID: value.binding.bindingID } })
    await value.grants.reserveAdmission(value.turnID, value.idempotencyKey, OPERATOR_NATIVE_CHECK_SCOPE)
    value.activate()
    expect(await value.grants.command(value.owner, value.requestID, value.binding)).toEqual(["bun", "test"])
    expect(await value.grants.command(value.owner, value.requestID, value.binding)).toEqual(["bun", "test"])
    await expect(value.grants.command(value.owner, id(), value.binding)).rejects.toThrow("unavailable")
    await expect(value.grants.command({ ...value.owner, revisionID: id() }, value.requestID, value.binding)).rejects.toThrow("unavailable")
    await value.grants.assertPublication(value.owner, value.requestID, value.binding)
  })

  it.each(["plan", "target", "secret", "generation"])("refuses a changed %s after a real check pin", async change => {
    const value = fixture()
    await value.grants.reserveAdmission(value.turnID, value.idempotencyKey, OPERATOR_NATIVE_CHECK_SCOPE)
    value.activate()
    const command = () => value.grants.command(value.owner, value.requestID, value.binding)
    expect(await command()).toEqual(["bun", "test"])
    const stored = [...value.values.values()][0] as { policy: string }
    if (change === "target") value.config.collectorID = id()
    if (change === "generation") value.state.turns = [{ id: value.turnID, sessionID: value.owner.sessionID,
      reservationID: value.owner.operationID, state: "running", runtimeGeneration: "replacement" }]
    if (change === "plan") stored.policy = stored.policy.replace('"test"', '"other"')
    if (change === "secret") stored.policy = stored.policy.replace('"none"', '"expanded"')
    await expect(command()).rejects.toThrow()
    await expect(value.grants.assertPublication(value.owner, value.requestID, value.binding)).rejects.toThrow()
  })

  it("rejects loss of runtime generation and a policy change during a pending wait", async () => {
    const value = fixture()
    await value.grants.reserveAdmission(value.turnID, value.idempotencyKey, OPERATOR_NATIVE_CHECK_SCOPE)
    value.activate()
    const { owner, grants, requestID, binding } = value
    value.state.turns = [{ id: owner.turnID, sessionID: owner.sessionID, reservationID: owner.operationID,
      state: "running", runtimeGeneration: "dispatch" }]
    value.runtime.generation = "dispatch"
    await grants.command(owner, requestID, binding)
    value.runtime.generation = undefined
    await expect(grants.command(owner, requestID, binding)).rejects.toThrow("unavailable")
    value.runtime.generation = "dispatch"
    await expect(grants.whileGranted(owner, requestID, async () => {
      value.config.imageID = "sha256:" + "b".repeat(64)
    })).rejects.toThrow("unavailable")
  })

  it("denies a wrong owner, changed repository binding, and revoked grant", async () => {
    const value = fixture()
    await value.grants.reserveAdmission(value.turnID, value.idempotencyKey, OPERATOR_NATIVE_CHECK_SCOPE)
    value.activate()
    const otherOwner = { ...value.owner, operationID: id() }
    await expect(value.grants.command(otherOwner, value.requestID, value.binding)).rejects.toThrow("owner conflict")
    const foreignBinding = repository()
    await expect(value.grants.command(value.owner, value.requestID, foreignBinding)).rejects.toThrow("unavailable")
    expect(await value.grants.revoke(value.turnID)).toBe(true)
    await expect(value.grants.command(value.owner, value.requestID, value.binding)).rejects.toThrow("unavailable")
    await expect(value.grants.assertPublication(value.owner, value.requestID, value.binding)).rejects.toThrow("unavailable")
  })

  it("refuses an admission key that does not resolve to the exact created turn", async () => {
    const value = fixture()
    await expect(value.grants.reserveAdmission(value.turnID, "wrong-key", OPERATOR_NATIVE_CHECK_SCOPE)).rejects.toThrow("admission conflict")
  })

  it("expires the fixed operator policy", async () => {
    const value = fixture()
    await value.grants.reserveAdmission(value.turnID, value.idempotencyKey, OPERATOR_NATIVE_CHECK_SCOPE)
    value.activate()
    value.advanceTime(30 * 60_000)
    await expect(value.grants.command(value.owner, value.requestID, value.binding)).rejects.toThrow("unavailable")
  })

  it("rejects stored grants with incomplete revision pins or a changed lifetime", async () => {
    const value = fixture()
    await value.grants.reserveAdmission(value.turnID, value.idempotencyKey, OPERATOR_NATIVE_CHECK_SCOPE)
    const key = [...value.values.keys()][0]
    if (!key) throw new Error("Missing admission grant")
    const original = value.values.get(key) as Record<string, unknown>
    value.values.set(key, { ...original, requestID: value.requestID })
    value.activate()
    await expect(value.grants.command(value.owner, value.requestID, value.binding)).rejects.toThrow("unavailable")
    value.values.set(key, { ...original, expiresAt: (original.expiresAt as number) + 1 })
    await expect(value.grants.command(value.owner, value.requestID, value.binding)).rejects.toThrow("unavailable")
  })

  it("pins canonical writer paths to one request and rejects read-only or cross-path use", async () => {
    const value = fixture()
    const request = { scope: NATIVE_CHECK_WRITE_SCOPE, paths: ["src/index.ts", "README.md"] } as const
    await value.grants.reserveAdmission(value.turnID, value.idempotencyKey, request)
    const stored = [...value.values.values()][0] as { scope: string; paths: string[] }
    expect(stored).toMatchObject({ scope: NATIVE_CHECK_WRITE_SCOPE, paths: ["README.md", "src/index.ts"] })
    expect(await value.grants.hasAdmissionGrant(value.turnID, value.idempotencyKey,
      { scope: NATIVE_CHECK_WRITE_SCOPE, paths: ["README.md", "src/index.ts"] })).toBe(true)
    value.activate()
    await expect(value.grants.command(value.owner, value.requestID, value.binding)).rejects.toThrow("unavailable")
    const paths = await value.grants.writeGrant(value.owner, value.requestID, value.binding)
    expect(paths).toEqual(["README.md", "src/index.ts"])
    expect(Object.isFrozen(paths)).toBe(true)
    await value.grants.assertWritePublication(value.owner, value.requestID, value.binding, ["src/index.ts", "README.md"])
    await expect(value.grants.assertWritePublication(value.owner, value.requestID, value.binding, ["README.md"]))
      .rejects.toThrow("unavailable")
    await expect(value.grants.assertPublication(value.owner, value.requestID, value.binding)).rejects.toThrow("unavailable")
    expect(await value.grants.revoke(value.turnID)).toBe(true)
    await expect(value.grants.writeGrant(value.owner, value.requestID, value.binding)).rejects.toThrow("unavailable")
    await expect(value.grants.assertWritePublication(value.owner, value.requestID, value.binding, paths)).rejects.toThrow("unavailable")
  })

  it("keeps a pending selection until first use verifies and pins the bound receipt", async () => {
    const value = fixture()
    const pending = { ...value.binding, status: "pending" as const, baseCommit: null }
    value.state.workspaceRepository = pending
    await value.grants.reserveAdmission(value.turnID, value.idempotencyKey,
      { scope: NATIVE_CHECK_WRITE_SCOPE, paths: ["README.md"] })
    expect([...value.values.values()][0]).toMatchObject({ binding: pending })
    value.state.workspaceRepository = value.binding
    value.activate()
    expect(await value.grants.writeGrant(value.owner, value.requestID, value.binding)).toEqual(["README.md"])
    expect([...value.values.values()][0]).toMatchObject({ binding: value.binding, revisionID: value.revisionID })
  })

  it("rejects invalid paths, duplicates, control directories, and unavailable writers", async () => {
    expect(parseNativeCheckGrant({ scope: NATIVE_CHECK_WRITE_SCOPE, paths: ["z.ts", "a.ts"] }))
      .toEqual({ scope: NATIVE_CHECK_WRITE_SCOPE, paths: ["a.ts", "z.ts"] })
    for (const paths of [[], ["../secret"], [".git/config"], [".stow/data"], ["node_modules/x"],
      [".env"], ["src/a.ts", "src/a.ts"], ["Readme.md", "readme.md"], ["src", "src/a.ts"]]) {
      expect(parseNativeCheckGrant({ scope: NATIVE_CHECK_WRITE_SCOPE, paths })).toBeUndefined()
    }
    const value = fixture()
    const denied = new OperatorNativeCheckGrants({ conversationID: "no-writer", storage: value.storage as never,
      store: { async get() { return value.state } } as never, checks: { async assertTurnOwner() {} } as never,
      source: {
        async head() { return { revisionID: value.revisionID, commit: "b".repeat(40), tree: "c".repeat(40) } },
        async snapshot() { throw new Error("unused") },
      } })
    await expect(denied.reserveAdmission(value.turnID, value.idempotencyKey,
      { scope: NATIVE_CHECK_WRITE_SCOPE, paths: ["README.md"] })).rejects.toThrow("admission conflict")
  })

  it("canonicalizes path ordering in the turn digest", async () => {
    const base = { text: "write these", delivery: "queue" }
    const first = await turnDigest({ ...base, nativeCheckGrant: { scope: NATIVE_CHECK_WRITE_SCOPE, paths: ["b", "a"] } })
    expect(await turnDigest({ ...base, nativeCheckGrant: { scope: NATIVE_CHECK_WRITE_SCOPE, paths: ["a", "b"] } })).toBe(first)
  })
})
