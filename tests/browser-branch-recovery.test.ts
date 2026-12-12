import { expect, test } from "bun:test"
import { branchReference, type WorkspaceRepositoryBinding } from "../src/workspace-repository"
import { compareSavedBranch, pendingBranches, updateBranchAttempt } from "../web/workspace/branch-recovery"
import { parseConversations } from "../web/workspace/data"

const prefix = "tenant:one:agent:two:"
const conversation = prefix + "work-branch"
const selection = { repository: "https://github.com/one/sample", baseBranch: "main", workingBranch: "task/updates" }
const pin = "a".repeat(40)
const receipt: WorkspaceRepositoryBinding = {
  ...selection, schemaVersion: 1, status: "pending", baseCommit: null, bindingID: crypto.randomUUID(),
}
const listed = branchReference(receipt)

test("verifies the binding identity, branch and explicit absence of a pin before enabling new work", () => {
  expect(compareSavedBranch(null)).toBe("ready")
  expect(compareSavedBranch(receipt, selection, listed)).toBe("ready")
  expect(compareSavedBranch(receipt, undefined, listed)).toBe("ready")
  expect(compareSavedBranch(receipt, selection)).toBe("retry")
  expect(compareSavedBranch(null, selection)).toBe("retry")
  expect(compareSavedBranch(null, selection, listed)).toBe("mismatch")
  expect(compareSavedBranch({ ...receipt, bindingID: crypto.randomUUID() }, undefined, listed)).toBe("mismatch")
  expect(compareSavedBranch(receipt, { ...selection, expectedBaseCommit: pin }, listed)).toBe("mismatch")
  expect(compareSavedBranch({ ...receipt, expectedBaseCommit: pin }, selection, listed)).toBe("mismatch")
  expect(compareSavedBranch(receipt, { ...selection, baseBranch: "other" })).toBe("mismatch")
  expect(compareSavedBranch(receipt, { ...selection, repository: "https://github.com/one/other" })).toBe("mismatch")
})

test("lists only the branch label and receipt identity and rejects malformed references", () => {
  const item = { key: conversation, lastSeenAt: 2 }
  const extra = { ...item, prompt: "discard", branch: { ...listed, private: true } }
  expect(parseConversations({ conversations: [extra] })).toEqual([{ ...item, branch: listed }])
  for (const branch of [{ ...listed, workingBranch: "../" }, { ...listed, bindingID: "" }, "invalid"]) {
    expect(() => parseConversations({ conversations: [{ ...item, branch }] })).toThrow()
  }
})

function withTab(action: (storage: Map<string, string>) => void) {
  const values = new Map<string, string>()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage")
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } })
  try { action(values) } finally {
    if (descriptor) Object.defineProperty(globalThis, "sessionStorage", descriptor)
    else Reflect.deleteProperty(globalThis, "sessionStorage")
  }
}

test("keeps unacknowledged entries separate by account, agent and conversation without persisting drafts", () => {
  withTab(storage => {
    const one = { conversation, selection }
    const two = { conversation: conversation + "2", selection }
    const unexpected = { ...one, prompt: "private" }
    updateBranchAttempt("scope", unexpected)
    updateBranchAttempt("scope", one)
    updateBranchAttempt("scope", two)
    expect([...storage.values()]).toEqual([JSON.stringify([two, one])])
    expect(pendingBranches("other", prefix)).toEqual([])
    expect(pendingBranches("scope", "tenant:one:agent:three:")).toEqual([])
    const stale = { conversation, selection: { ...selection, expectedBaseCommit: pin } }
    expect(() => updateBranchAttempt("scope", stale)).toThrow()
    expect(() => updateBranchAttempt("scope", stale, true)).toThrow()
    updateBranchAttempt("scope", one, true)
    expect(pendingBranches("scope", prefix)).toEqual([two])
    updateBranchAttempt("scope", two, true)
    expect(storage.size).toBe(0)
  })
})

test("refuses unsafe storage data, overwrites and eviction of unconfirmed attempts", () => {
  withTab(storage => {
    const attempt = { conversation, selection }
    expect(() => updateBranchAttempt(null, attempt)).toThrow()
    const credential = { ...selection, repository: "https://token@github.com/example/test" }
    expect(() => updateBranchAttempt("scope", { conversation, selection: credential })).toThrow()
    expect(storage.size).toBe(0)
    for (let index = 0; index < 20; index++) updateBranchAttempt("scope", { ...attempt, conversation: conversation + index })
    expect(() => updateBranchAttempt("scope", attempt)).toThrow()
    expect(pendingBranches("scope", prefix)).toHaveLength(20)
    for (const key of storage.keys()) storage.set(key, "invalid")
    expect(pendingBranches("scope", prefix)).toEqual([])
    expect(() => updateBranchAttempt("scope", attempt)).toThrow()
  })
})
