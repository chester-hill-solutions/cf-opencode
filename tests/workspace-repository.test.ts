import { backend } from "../src/blood/backend"
import { wasm } from "../src/blood/runtime"
import { expect, test } from "bun:test"
import { ConversationStore, hasBenignSlackControlHistory, isBenignSlackControlTombstones, type ConversationState, type KeyValueStorage } from "../src/state"
import {
  parseWorkspaceRepositoryImportIdentity,
  parseWorkspaceRepositoryBinding,
  parseWorkspaceRepositoryReceipt,
  parseWorkspaceRepositorySelection,
  sameWorkspaceRepositorySelection,
  WorkspaceRepositoryConflictError,
  WorkspaceRepositoryImportUnavailableError,
  WorkspaceRepositoryValidationError,
  type WorkspaceRepositoryBinding,
  type WorkspaceRepositoryReceipt,
} from "../src/workspace-repository"
import { prepareWorkspaceRepositoryImport } from "../src/conversation/repository-import"
import { workspaceRepositoryRoute } from "../src/conversation/workspace-repository-route"
import { SESSION_OWNER_KEY } from "../src/conversation/session-owner"

const selection = { repository: "https://github.com/owner/repo", baseBranch: "main", workingBranch: "aboiteau/task-123" }
const firstID = "11111111-1111-4111-8111-111111111111"
const secondID = "22222222-2222-4222-8222-222222222222"
const pending = { ...selection, schemaVersion: 1, bindingID: firstID, status: "pending", baseCommit: null } satisfies WorkspaceRepositoryBinding
const receipt = { ...pending, status: "bound", baseCommit: "a".repeat(40) } satisfies WorkspaceRepositoryReceipt

class MemoryStorage implements KeyValueStorage {
  readonly values = new Map<string, unknown>()
  writes = 0
  loseAcknowledgement = false
  async get<T>(key: string): Promise<T | undefined> { return structuredClone(this.values.get(key)) as T | undefined }
  async put(key: string, value: unknown): Promise<void> {
    this.writes++
    this.values.set(key, structuredClone(value))
    if (this.loseAcknowledgement) { this.loseAcknowledgement = false; throw new Error("synthetic lost storage acknowledgement") }
  }
  async delete(key: string): Promise<boolean> { return this.values.delete(key) }
}

test("selection canonicalizes credential-free GitHub identity and preserves branch case", () => {
  expect(parseWorkspaceRepositorySelection({ ...selection, repository: "HTTPS://GITHUB.COM/Owner/Repo.GIT/", baseBranch: "Release/V1", workingBranch: "aboiteau/Task_123" })).toEqual({ ...selection, baseBranch: "Release/V1", workingBranch: "aboiteau/Task_123" })
  expect(parseWorkspaceRepositorySelection({ ...selection, repository: "https://github.com/a/.github.git" }).repository).toBe("https://github.com/a/.github")
  expect(sameWorkspaceRepositorySelection(selection, { ...selection })).toBe(true)
  expect(sameWorkspaceRepositorySelection(selection, { ...selection, baseBranch: "next" })).toBe(false)
  expect(new WorkspaceRepositoryConflictError().code).toBe("WORKSPACE_REPOSITORY_CONFLICT")
})

test("accepted repository canonicalization is idempotent and repeated git suffixes are rejected", () => {
  for (const repository of ["https://github.com/owner/repo", "HTTPS://GITHUB.COM/Owner/Repo.GIT/", "https://github.com/a/.github.git", "https://github.com/o/project.git-tools.git", "https://github.com/o/project-git"]) {
    const canonical = parseWorkspaceRepositorySelection({ ...selection, repository })
    expect(parseWorkspaceRepositorySelection(canonical)).toEqual(canonical)
    expect(parseWorkspaceRepositoryBinding({ ...canonical, schemaVersion: 1, bindingID: firstID, status: "pending", baseCommit: null }).repository).toBe(canonical.repository)
  }
  for (const repository of ["https://github.com/o/foo.git.git", "https://github.com/o/foo.git.git.git", "https://github.com/o/foo.GIT.git/", "https://github.com/o/.git.git"]) {
    expect(() => parseWorkspaceRepositorySelection({ ...selection, repository })).toThrow(WorkspaceRepositoryValidationError)
  }
})

test("selection rejects alternate transports, credentials, URL ambiguity and unknown fields", () => {
  const repositories = [
    "http://github.com/owner/repo", "ssh://git@github.com/owner/repo", "git@github.com:owner/repo", "/tmp/repo", "-upload-pack=evil",
    "https://user:secret@github.com/owner/repo", "https://github.com:443/owner/repo", "https://github.com.evil/owner/repo",
    "https://github.com/owner/repo?token=secret", "https://github.com/owner/repo#main", "https://github.com/owner/repo/extra",
    "https://github.com/owner/%72epo", "https://github.com/owner/..", "https://github.com/owner/.", "https://github.com/-owner/repo",
    "https://github.com/owner-/repo", "https://github.com/own--er/repo", " https://github.com/owner/repo", "https://github.com/owner/repo\n",
  ]
  for (const repository of repositories) expect(() => parseWorkspaceRepositorySelection({ ...selection, repository })).toThrow(WorkspaceRepositoryValidationError)
  for (const value of [null, [], { ...selection, token: "secret" }, { repository: selection.repository }, { ...selection, workingBranch: selection.baseBranch }]) expect(() => parseWorkspaceRepositorySelection(value)).toThrow()
})

test("branch validation rejects options, ref expressions, traversal and lockfile names", () => {
  for (const branch of ["-main", "HEAD", "head", "refs/heads/main", "main~1", "main^", "main@{1}", "a:b", "a?b", "a*b", "a[b", "a\\b", "a b", "a\nb", ".main", "a/.hidden", "a..b", "a//b", "a/", "a.", "a.lock", "a.LOCK/next", "x".repeat(201)]) {
    expect(() => parseWorkspaceRepositorySelection({ ...selection, baseBranch: branch })).toThrow()
    expect(() => parseWorkspaceRepositorySelection({ ...selection, workingBranch: branch })).toThrow()
  }
  expect(() => parseWorkspaceRepositorySelection({ ...selection, workingBranch: "MAIN" })).toThrow()
})

test("binding and receipt parsers enforce canonical versioned identity and exact resolution states", () => {
  expect(parseWorkspaceRepositoryBinding(pending)).toEqual(pending)
  expect(parseWorkspaceRepositoryReceipt(receipt)).toEqual(receipt)
  expect(parseWorkspaceRepositoryReceipt({ ...receipt, baseCommit: "b".repeat(64) }).baseCommit).toHaveLength(64)
  for (const value of [
    { ...pending, schemaVersion: 2 }, { ...pending, repository: "https://github.com/OWNER/REPO.git" },
    { ...pending, bindingID: "not-a-uuid" }, { ...pending, bindingID: firstID.toUpperCase().replace("1111", "AAAA") },
    { ...pending, status: "selected" }, { ...pending, baseCommit: "a".repeat(40) }, { ...receipt, baseCommit: null },
    { ...receipt, baseCommit: "A".repeat(40) }, { ...receipt, baseCommit: "a".repeat(39) }, { ...receipt, extra: true },
  ]) expect(() => parseWorkspaceRepositoryBinding(value)).toThrow()
  expect(() => parseWorkspaceRepositoryReceipt(pending)).toThrow()
})

test("concurrent selections use the existing serialized store path and never retarget", async () => {
  const storage = new MemoryStorage(), store = new ConversationStore(storage)
  const results = await Promise.all([
    store.selectWorkspaceRepository(selection, firstID),
    store.selectWorkspaceRepository({ ...selection, repository: "https://github.com/owner/other" }, secondID),
  ])
  expect(results.map(result => result.kind)).toEqual(["selected", "conflict"])
  expect((await store.get()).workspaceRepository).toEqual(pending)
  expect(storage.writes).toBe(1)
  await store.patch({ phase: "running", sessionID: "session-existing", budgetReservation: { reservationID: "hold", dispatched: true } })
  const writes = storage.writes
  const retry = await store.selectWorkspaceRepository({ ...selection, repository: "https://github.com/OWNER/REPO.git" }, secondID)
  expect(retry).toEqual({ kind: "existing", binding: pending })
  expect(storage.writes).toBe(writes)
})

test("a lost selection acknowledgement survives store reconstruction without replacing its ID", async () => {
  const storage = new MemoryStorage(), store = new ConversationStore(storage)
  storage.loseAcknowledgement = true
  await expect(store.selectWorkspaceRepository(selection, firstID)).rejects.toThrow("lost storage acknowledgement")
  const restarted = new ConversationStore(storage)
  expect(await restarted.selectWorkspaceRepository(selection, secondID)).toEqual({ kind: "existing", binding: pending })
  expect(storage.writes).toBe(1)
})

test("existing execution, queue, usage, checkpoint and permission history block first selection", async () => {
  const blockers: Array<Partial<ConversationState>> = [
    { phase: "admitting" }, { phase: "running" }, { phase: "settling" }, { phase: "queued" },
    { sessionID: "session" }, { seen: ["evt"] }, { pending: { per_1: "session" } },
    { permissionNotifications: { per_1: { sessionID: "session", delivered: true, attempts: 1, nextAttemptAt: 0 } } },
    { queue: [{ id: "queued", enqueuedAt: 1, source: "http", text: "accepted", attempts: 0 }] },
    { budgetReservation: { reservationID: "hold", dispatched: false } }, { containerStarts: 1 }, { runStartedAt: 1 },
    { settingsVersion: 1 }, { turnBaseline: "message" }, { lastReply: "prior reply" }, { slackEngaged: true },
    { checkpointKey: "archive" }, { checkpointFingerprint: "digest" }, { checkpointPending: true },
    { checkpointManifest: { workspace: { key: "archive", size: 12, encrypted: true }, createdAt: 1 } },
    { usage: { date: "2026-11-15", costUSD: 0, input: 0, output: 0 } }, { usageError: "unknown" },
    { lifecycleJobsSealed: true }, { admissionID: "admission" }, { announcedForms: ["question"] },
  ]
  for (const history of blockers) {
    const storage = new MemoryStorage(), store = new ConversationStore(storage)
    await store.patch(history)
    const before = structuredClone(storage.values.get("state")), writes = storage.writes
    expect(await store.selectWorkspaceRepository(selection, firstID)).toEqual({ kind: "busy" })
    expect(storage.values.get("state")).toEqual(before)
    expect(storage.writes).toBe(writes)
  }
})

test("pre-start preferences are preserved and malformed retained bindings fail closed", async () => {
  const storage = new MemoryStorage(), store = new ConversationStore(storage)
  await store.patch({ phase: "idle", modelOverride: "opencode/model", containerStarts: 0 })
  expect((await store.selectWorkspaceRepository(selection, firstID)).kind).toBe("selected")
  expect((await store.get()).modelOverride).toBe("opencode/model")
  storage.values.set("state", { workspaceRepository: { ...pending, bindingID: "invalid" } })
  const writes = storage.writes
  expect(await store.selectWorkspaceRepository(selection, firstID)).toEqual({ kind: "conflict" })
  expect(await store.acknowledgeWorkspaceRepository(receipt)).toBe(false)
  expect(storage.writes).toBe(writes)
})

test("old images reject pins before selection and still accept a separate unpinned branch", async () => {
  const storage = new MemoryStorage(), store = new ConversationStore(storage)
  const put = (body: unknown) => workspaceRepositoryRoute(new Request("https://conversation/workspace/repository", {
    method: "PUT", body: JSON.stringify(body),
  }), {
    store, storage: { list: async () => new Map(storage.values) },
    settings: async () => ({ workspaceRepo: "", workspaceBranch: "main" }),
    withLock: operation => operation(), exclusive: operation => operation(), runtimeBusy: async () => false,
  })
  expect((await put({ ...selection, expectedBaseCommit: "a".repeat(40) })).status).toBe(422)
  expect((await store.get()).workspaceRepository).toBeUndefined()
  expect((await put(selection)).status).toBe(201)
  expect((await store.get()).workspaceRepository).not.toHaveProperty("expectedBaseCommit")
})

test("fresh embedded owner metadata permits repository selection only with the exact marker", async () => {
  for (const marker of [{ schemaVersion: 1, owner: "embedded" }, { schemaVersion: 2, owner: "embedded" }]) {
    const storage = new MemoryStorage(), store = new ConversationStore(storage)
    storage.values.set(SESSION_OWNER_KEY, marker)
    const response = await workspaceRepositoryRoute(new Request("https://conversation/workspace/repository", {
      method: "PUT", body: JSON.stringify(selection), headers: { "content-type": "application/json" },
    }), {
      store,
      storage: { list: async () => new Map(storage.values) },
      settings: async () => ({ workspaceRepo: selection.repository, workspaceBranch: selection.baseBranch }),
      withLock: operation => operation(), exclusive: operation => operation(), runtimeBusy: async () => false,
    })
    expect(response.status).toBe(marker.schemaVersion === 1 ? 201 : 409)
  }
})

test("materialization acknowledgement is idempotent and the first base commit is immutable", async () => {
  const storage = new MemoryStorage(), store = new ConversationStore(storage)
  await store.selectWorkspaceRepository(selection, firstID)
  for (const invalid of [pending, { ...receipt, bindingID: secondID }, { ...receipt, workingBranch: "aboiteau/other" }, { ...receipt, repository: "https://github.com/owner/other" }]) expect(await store.acknowledgeWorkspaceRepository(invalid)).toBe(false)
  expect((await store.get()).workspaceRepository).toEqual(pending)
  await store.patch({ phase: "admitting" })
  storage.loseAcknowledgement = true
  await expect(store.acknowledgeWorkspaceRepository(receipt)).rejects.toThrow("lost storage acknowledgement")
  const restarted = new ConversationStore(storage), writes = storage.writes
  expect(await restarted.acknowledgeWorkspaceRepository(receipt)).toBe(true)
  expect(await restarted.acknowledgeWorkspaceRepository({ ...receipt, baseCommit: "b".repeat(40) })).toBe(false)
  expect((await restarted.get()).workspaceRepository).toEqual(receipt)
  expect(storage.writes).toBe(writes)
})

test("trusted import is scoped, validates the immutable root, and recovers a lost state acknowledgement without repeating", async () => {
  const storage = new MemoryStorage(), store = new ConversationStore(storage)
  await store.selectWorkspaceRepository(selection, firstID)
  const tree = "b".repeat(40), snapshotSHA256 = "c".repeat(64)
  // Frozen vector is produced by the host's workspaceRepositoryImportRevisionID.
  const revisionID = "8a092d66-efb8-8b13-a1ca-b019cbee08fb"
  const calls: Array<{ url: string; authorization: string | null; body: unknown }> = []
  const importer = { async fetch(input: Request | string | URL, init?: RequestInit) {
    const request = input instanceof Request ? input : new Request(String(input), init)
    calls.push({ url: request.url, authorization: request.headers.get("authorization"), body: await request.json() })
    return Response.json({ schemaVersion: 1, tenantID: "tenant-fixture", conversationID: "conversation-fixture", bindingID: firstID,
      revisionID, commit: receipt.baseCommit, tree, snapshotSHA256, reused: false, binding: receipt })
  } }
  storage.loseAcknowledgement = true
  await expect(prepareWorkspaceRepositoryImport({ importer, peerToken: "private-peer-token-fixture", store, tenantID: "tenant-fixture", conversationID: "conversation-fixture" }))
    .rejects.toThrow("lost storage acknowledgement")
  const restarted = new ConversationStore(storage)
  const saved = await restarted.get()
  expect(saved.workspaceRepository).toEqual(receipt)
  expect(saved.workspaceRepositoryImport).toEqual({ schemaVersion: 1, bindingID: firstID, revisionID, commit: receipt.baseCommit, tree, snapshotSHA256 })
  await prepareWorkspaceRepositoryImport({ importer, peerToken: "private-peer-token-fixture", store: restarted, tenantID: "tenant-fixture", conversationID: "conversation-fixture" })
  expect(calls).toHaveLength(1)
  expect(calls[0]).toEqual({
    url: "https://workspace-importer/workspace/repository/import",
    authorization: "Bearer private-peer-token-fixture",
    body: { schemaVersion: 1, tenantID: "tenant-fixture", conversationID: "conversation-fixture", binding: pending },
  })
  if (!saved.workspaceRepositoryImport) throw new Error("expected import identity")
  expect(parseWorkspaceRepositoryImportIdentity(saved.workspaceRepositoryImport)).toEqual(saved.workspaceRepositoryImport)
})

test("trusted import mismatch leaves the selected repository pending", async () => {
  const storage = new MemoryStorage(), store = new ConversationStore(storage)
  await store.selectWorkspaceRepository(selection, firstID)
  const importer = { async fetch() {
    return Response.json({ schemaVersion: 1, tenantID: "tenant-fixture", conversationID: "conversation-fixture", bindingID: firstID,
      revisionID: secondID, commit: receipt.baseCommit,
      tree: "b".repeat(40), snapshotSHA256: "c".repeat(64), reused: false, binding: receipt })
  } }
  await expect(prepareWorkspaceRepositoryImport({ importer, peerToken: "private-peer-token-fixture", store, tenantID: "tenant-fixture", conversationID: "conversation-fixture" }))
    .rejects.toMatchObject({ detail: "trusted repository import did not match the selected binding" })
  expect((await store.get()).workspaceRepository).toEqual(pending)
  expect((await store.get()).workspaceRepositoryImport).toBeUndefined()
})

test("configured importer without its dedicated peer credential fails closed before contacting the host", async () => {
  const storage = new MemoryStorage(), store = new ConversationStore(storage)
  await store.selectWorkspaceRepository(selection, firstID)
  let calls = 0
  const importer = { async fetch() { calls++; return new Response(null, { status: 401 }) } }
  await expect(prepareWorkspaceRepositoryImport({ importer, store, tenantID: "tenant-fixture", conversationID: "conversation-fixture" }))
    .rejects.toMatchObject({ detail: "trusted repository import scope is unavailable" })
  expect(calls).toBe(0)
  expect((await store.get()).workspaceRepository).toEqual(pending)
})

test("pending embedded selection cannot bypass a missing importer; trusted prior binding can", async () => {
  const storage = new MemoryStorage(), store = new ConversationStore(storage)
  await store.selectWorkspaceRepository(selection, firstID)
  await expect(prepareWorkspaceRepositoryImport({ store, tenantID: "tenant-fixture", conversationID: "conversation-fixture" }))
    .rejects.toBeInstanceOf(WorkspaceRepositoryImportUnavailableError)
  expect((await store.get()).workspaceRepository).toEqual(pending)
  expect(await store.acknowledgeWorkspaceRepository(receipt)).toBe(true)
  await prepareWorkspaceRepositoryImport({ store, tenantID: "tenant-fixture", conversationID: "conversation-fixture" })
  expect((await store.get()).workspaceRepository).toEqual(receipt)
})

test("unknown host acknowledgements and transient gateway statuses stay retryable", async () => {
  for (const status of [408, 425, 429, 500, 502, 503, 504]) {
    const storage = new MemoryStorage(), store = new ConversationStore(storage)
    await store.selectWorkspaceRepository(selection, firstID)
    let calls = 0
    const importer = { async fetch() {
      calls++
      return Response.json({ code: "WORKSPACE_REPOSITORY_IMPORT_UNKNOWN" }, { status })
    } }
    await expect(prepareWorkspaceRepositoryImport({ importer, peerToken: "private-peer-token-fixture", store,
      tenantID: "tenant-fixture", conversationID: "conversation-fixture" })).rejects.toBeInstanceOf(WorkspaceRepositoryImportUnavailableError)
    expect(calls).toBe(1)
    expect((await store.get()).workspaceRepository).toEqual(pending)
    expect((await store.get()).workspaceRepositoryImport).toBeUndefined()
  }
})

test("stored import identity must remain bound to its deterministic root after restart", async () => {
  const storage = new MemoryStorage(), store = new ConversationStore(storage)
  await store.selectWorkspaceRepository(selection, firstID)
  await store.acknowledgeWorkspaceRepository(receipt)
  storage.values.set("state", {
    ...(await store.get()),
    workspaceRepositoryImport: { schemaVersion: 1, bindingID: firstID, revisionID: secondID, commit: receipt.baseCommit,
      tree: "b".repeat(40), snapshotSHA256: "c".repeat(64) },
  })
  await expect(prepareWorkspaceRepositoryImport({ store: new ConversationStore(storage), tenantID: "tenant-fixture",
    conversationID: "conversation-fixture" })).rejects.toMatchObject({ detail: "repository import identity does not match its immutable revision" })

  const orphanStorage = new MemoryStorage()
  orphanStorage.values.set("state", { workspaceRepositoryImport: { schemaVersion: 1, bindingID: firstID, revisionID: secondID,
    commit: receipt.baseCommit, tree: "b".repeat(40), snapshotSHA256: "c".repeat(64) } })
  await expect(prepareWorkspaceRepositoryImport({ store: new ConversationStore(orphanStorage), tenantID: "tenant-fixture",
    conversationID: "conversation-fixture" })).rejects.toMatchObject({ detail: "repository import identity has no selected binding" })
})

test("generic state patches cannot bypass the binding mutation path", async () => {
  const storage = new MemoryStorage(), store = new ConversationStore(storage)
  await store.selectWorkspaceRepository(selection, firstID)
  const writes = storage.writes
  await expect(store.patch({ workspaceRepository: undefined })).rejects.toThrow(WorkspaceRepositoryConflictError)
  await expect(store.patch({ workspaceRepository: parseWorkspaceRepositoryReceipt(receipt) })).rejects.toThrow(WorkspaceRepositoryConflictError)
  await expect(store.patch({ workspaceRepositoryImport: undefined })).rejects.toThrow(WorkspaceRepositoryConflictError)
  await expect(store.patch({ workspaceRepositoryImport: { schemaVersion: 1, bindingID: firstID, revisionID: secondID,
    commit: receipt.baseCommit, tree: "b".repeat(40), snapshotSHA256: "c".repeat(64) } })).rejects.toThrow(WorkspaceRepositoryConflictError)
  expect((await store.get()).workspaceRepository).toEqual(pending)
  expect(storage.writes).toBe(writes)
})

test("only newly proven benign Slack controls permit help then repository selection", async () => {
  const storage = new MemoryStorage(), store = new ConversationStore(storage)
  expect(await store.claimEvent("help-1", "help")).toBe(true)
  await store.patch({ slackEngaged: true })
  await store.markTombstone("help-1", "help")
  expect(await store.claimEvent("malformed-repo", "repo")).toBe(true)
  await store.markTombstone("malformed-repo", "repo")
  expect(hasBenignSlackControlHistory(await store.get())).toBe(true)
  const key = "tombstones:" + new Date().toISOString().slice(0, 10)
  expect(isBenignSlackControlTombstones(storage.values.get(key), await store.get())).toBe(true)
  expect((await store.selectWorkspaceRepository(selection, firstID)).kind).toBe("selected")
  expect(await store.claimEvent("help-1", "help")).toBe(false)
  expect((await store.selectWorkspaceRepository(selection, secondID)).binding?.bindingID).toBe(firstID)
})

test("legacy, unknown and non-control history cannot be laundered by later harmless commands", async () => {
  for (const initial of [{ seen: ["legacy"] }, { slackEngaged: true }, { sessionID: "old-session" }, { containerStarts: 1 }]) {
    const storage = new MemoryStorage(), store = new ConversationStore(storage)
    storage.values.set("state", { pending: {}, seen: [], ...initial })
    await store.claimEvent("help", "help")
    await store.patch({ slackEngaged: true })
    expect((await store.selectWorkspaceRepository(selection, firstID)).kind).toBe("busy")
  }
  const storage = new MemoryStorage(), store = new ConversationStore(storage)
  await Promise.all([store.claimEvent("help", "help"), store.claimEvent("ordinary-prompt")])
  await store.claimEvent("repo", "repo")
  expect(hasBenignSlackControlHistory(await store.get())).toBe(false)
  expect((await store.selectWorkspaceRepository(selection, firstID)).kind).toBe("busy")
})

test("benign tombstone allowlist refuses mixed legacy rows and malformed provenance", async () => {
  const storage = new MemoryStorage(), store = new ConversationStore(storage)
  await store.claimEvent("help", "help")
  await store.markTombstone("help", "help")
  const state = await store.get(), key = "tombstones:" + new Date().toISOString().slice(0, 10)
  const row = await storage.get<Record<string, unknown>>(key)
  expect(isBenignSlackControlTombstones({ ...row, legacy: Date.now() }, state)).toBe(false)
  expect(isBenignSlackControlTombstones({ ...row, evil: { schemaVersion: 1, kind: "benign_slack_control", at: Date.now(), command: "new" } }, state)).toBe(false)
  expect(hasBenignSlackControlHistory({ ...state, seen: ["different"] })).toBe(false)
  await expect(store.patch({ slackControlHistory: state.slackControlHistory })).rejects.toThrow("provenance")
  storage.values.set(key, { oldUnproven: Date.now() - 48 * 60 * 60 * 1000, malformedLegacy: null })
  await store.markTombstone("help", "help")
  const retained = await storage.get<Record<string, unknown>>(key)
  expect(retained).toHaveProperty("oldUnproven")
  expect(retained).toHaveProperty("malformedLegacy", null)
  expect(isBenignSlackControlTombstones(retained, await store.get())).toBe(false)
  const unknownTimestamp = Date.now() - 48 * 60 * 60 * 1000
  storage.values.set(key, { help: unknownTimestamp })
  await store.markTombstone("help", "help")
  expect((await storage.get<Record<string, unknown>>(key))?.help).toBe(unknownTimestamp)
})

test("pinned bindings reject malformed, missing or mismatched commit evidence", async () => {
  const expectedBaseCommit = receipt.baseCommit
  for (const invalid of [null, undefined, "HEAD", "0".repeat(40), "a".repeat(39), "A".repeat(40)]) {
    expect(() => parseWorkspaceRepositorySelection({ ...selection, expectedBaseCommit: invalid })).toThrow()
  }
  const store = new ConversationStore(new MemoryStorage())
  const pinned = { ...selection, expectedBaseCommit }
  expect((await store.selectWorkspaceRepository(pinned, firstID)).kind).toBe("selected")
  expect((await store.selectWorkspaceRepository(selection, secondID)).kind).toBe("conflict")
  expect((await store.selectWorkspaceRepository({ ...pinned, expectedBaseCommit: "b".repeat(40) }, secondID)).kind).toBe("conflict")
  expect(await store.acknowledgeWorkspaceRepository(receipt)).toBe(false)
  expect(await store.acknowledgeWorkspaceRepository({ ...receipt, expectedBaseCommit, baseCommit: "b".repeat(40) })).toBe(false)
  expect((await store.get()).workspaceRepository).toEqual({ ...pending, expectedBaseCommit })
  expect(await store.acknowledgeWorkspaceRepository({ ...receipt, expectedBaseCommit })).toBe(true)
})

test("import validation and request planning leave the peer token on the host", () => {
  const peerToken = crypto.randomUUID()
  expect(backend.repositoryImportValidPeerToken({ peerToken }).valid).toBe(true)
  expect(Buffer.from(wasm.memory.buffer).includes(peerToken)).toBe(false)
  const plan = backend.repositoryImportRequestPlan({ peerToken, binding: pending, tenantID: "tenant", conversationID: "work" })
  expect(plan.authorization).toBe(`Bearer ${peerToken}`)
  expect(Buffer.from(wasm.memory.buffer).includes(peerToken)).toBe(false)
})

test("the durable binding checks the authenticated conversation workspace before storing a pin", async () => {
  const storage = new MemoryStorage(), store = new ConversationStore(storage)
  const body = JSON.stringify({ ...selection, expectedBaseCommit: "d".repeat(40) })
  const env = { WORKSPACE_PINNED_STARTS: "true", WORKSPACE_FEATURE_FLAGS: '{"one":{"pinnedStarts":true}}' }
  const bind = (key: string) => workspaceRepositoryRoute(new Request("https://conversation/workspace/repository", {
    method: "PUT", body, headers: { "x-aboiteau-pinned-starts": "1" },
  }), {
    rollout: { env, key }, store, storage: { list: async () => new Map(storage.values) },
    settings: async () => ({ workspaceRepo: "", workspaceBranch: "main" }),
    withLock: operation => operation(), exclusive: operation => operation(), runtimeBusy: async () => false,
  })
  expect((await bind("tenant:two:agent:main:work")).status).toBe(422)
  expect((await bind("unknown")).status).toBe(422)
  expect(storage.writes).toBe(0)
  expect((await bind("tenant:one:agent:main:work")).status).toBe(201)
})
