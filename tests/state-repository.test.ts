import { expect, test } from "bun:test"
import { ConversationStore, type ConversationState, type KeyValueStorage } from "../src/state.js"
import { freshWorkspaceRepositoryState, repositoryAcknowledgement } from "../src/blood/state-repository.js"

const selection = { repository: "https://github.com/example/project", baseBranch: "main", workingBranch: "task" }
const bindingID = "11111111-1111-4111-8111-111111111111"
const receipt = { ...selection, schemaVersion: 1, bindingID, status: "bound", baseCommit: "a".repeat(40) } as const
const identity = { schemaVersion: 1, bindingID, commit: receipt.baseCommit, revisionID: crypto.randomUUID(),
  tree: "b".repeat(40), snapshotSHA256: "c".repeat(64) } as const

test("freshness observes entries before rereading phase and short circuits before pending", () => {
  const reads: string[] = []
  const state: ConversationState = {
    seen: [],
    get phase(): "running" { reads.push("phase"); return "running" },
    get pending() { reads.push("pending"); return {} },
    get slackControlHistory() { reads.push("history"); return undefined },
  }
  expect(freshWorkspaceRepositoryState(state)).toBe(false)
  expect(reads).toEqual(["history", "phase", "pending", "history", "phase", "phase"])
})

test("import reads prior identity only after matching receipt and preserves parse error boundaries", () => {
  const failure = new Error("prior")
  let reads = 0
  const state = { seen: [], pending: {}, workspaceRepository: receipt,
    get workspaceRepositoryImport(): typeof identity { reads++; throw failure },
  }
  expect(repositoryAcknowledgement(state, receipt, { ...identity, commit: "d".repeat(40) })).toEqual({ result: false })
  expect(reads).toBe(0)
  expect(() => repositoryAcknowledgement(state, receipt, identity)).toThrow(failure)
  const malformed = { seen: [], pending: {}, workspaceRepository: receipt,
    get workspaceRepositoryImport() { if (++reads === 2) return identity; throw failure },
  }
  expect(repositoryAcknowledgement(malformed, receipt, identity)).toEqual({ result: false })
  expect(reads).toBe(3)
})

test("selection shares the persisted candidate and an import retry never replaces the stored objects", async () => {
  let value: unknown
  let writes = 0
  const storage: KeyValueStorage = {
    async get<T>() { return value as T },
    async put(_, next) { writes++; value = next },
    async delete() { return false },
  }
  const store = new ConversationStore(storage)
  const selected = await store.selectWorkspaceRepository(selection, bindingID)
  expect((await store.get()).workspaceRepository).toBe(selected.binding)
  expect(await store.acknowledgeWorkspaceRepositoryImport(receipt, identity)).toBe(true)
  const prior = value
  expect(await store.acknowledgeWorkspaceRepositoryImport(receipt, identity)).toBe(true)
  expect(value).toBe(prior)
  expect(writes).toBe(2)
})
