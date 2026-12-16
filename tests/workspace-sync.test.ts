import { afterEach, expect, spyOn, test } from "bun:test"
import { ConversationWorkspaceSync } from "../src/conversation/workspace-sync"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import type { WorkspaceSyncStatus } from "../src/workspace-sync"

const local = "a".repeat(40)
const remote = "b".repeat(40)
const credential = `github_pat_${"a".repeat(70)}`
const binding: WorkspaceRepositoryReceipt = {
  schemaVersion: 1, bindingID: "1de2c038-ee27-4e12-926f-31f95902c277", repository: "https://github.com/example/fixture",
  baseBranch: "main", workingBranch: "codex/task", status: "bound", baseCommit: local,
}

let mock: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined
afterEach(() => { mock?.mockRestore() })

function fixture() {
  const records = new Map<string, unknown>()
  const gitHost = { warm: true, busy: false, head: local, binding: { ...binding } }
  const requests: unknown[] = []
  const schedule = { armed: 0, cancelled: 0 }
  const requestedRepositories: string[] = []
  const create = () => new ConversationWorkspaceSync({
    storage: {
      get: async <T>(key: string) => records.get(key) as T | undefined,
      put: async (key, value) => { records.set(key, value) },
      delete: async key => records.delete(key),
    },
    state: async () => ({ workspaceRepository: gitHost.binding }),
    withLock: task => task(), busy: async () => gitHost.busy, warm: () => gitHost.warm,
    head: async () => ({ commit: gitHost.head, tree: local, observedAt: 1 }),
    control: async init => { requests.push(JSON.parse(String(init.body))); gitHost.head = remote; return Response.json("synced") },
    token: async repository => { requestedRepositories.push(repository); return credential },
    schedule: async () => { schedule.armed++ }, cancel: async () => { schedule.cancelled++ },
  })
  return { create, gitHost, requests, schedule, requestedRepositories }
}

function request(method: string, body?: unknown) {
  return new Request("https://conversation/workspace/sync", { method, body: body === undefined ? undefined : JSON.stringify(body) })
}

test("manual is the default and only explicit sync changes the checkout", async () => {
  const f = fixture(), sync = f.create()
  mock = spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json([{ ref: "refs/heads/codex/task", object: { type: "commit", sha: remote } }]))
  expect(await (await sync.fetch(request("GET"))).json()).toMatchObject({ mode: "manual", result: null })
  expect(await sync.automatic()).toBeUndefined()
  expect(mock).not.toHaveBeenCalled()
  expect(await (await sync.fetch(request("POST"))).json()).toMatchObject({ mode: "manual", result: { outcome: "synced" } })
  expect(f.requests).toEqual([{ workspaceRepository: binding, expected: local, target: remote, token: credential }])
  expect(f.requestedRepositories).toEqual([binding.repository])
  expect(mock).toHaveBeenCalledWith(expect.stringContaining("/git/matching-refs/heads/codex%2Ftask"), expect.objectContaining({
    headers: expect.objectContaining({ authorization: `Bearer ${credential}` }),
  }))
})

test("Keep synced survives reconstruction, skips busy and cold workspaces, and stops when set back to manual", async () => {
  const f = fixture(), sync = f.create()
  mock = spyOn(globalThis, "fetch")
  expect(await (await sync.fetch(request("PUT", { mode: "keep-synced" }))).json()).toMatchObject({ mode: "keep-synced" })
  expect(f.schedule.armed).toBe(1)
  const restarted = f.create()
  f.gitHost.busy = true
  expect(await restarted.automatic()).toMatchObject({ rescheduleAt: expect.any(Number) })
  f.gitHost.warm = false
  expect(await restarted.automatic()).toBeUndefined()
  expect(await (await restarted.fetch(request("POST"))).status).toBe(409)
  expect(mock).not.toHaveBeenCalled()
  f.gitHost.busy = false
  f.gitHost.warm = true
  await restarted.arm()
  expect(f.schedule.armed).toBe(2)
  mock.mockResolvedValueOnce(Response.json([{ ref: "refs/heads/codex/task", object: { type: "commit", sha: remote } }]))
  mock.mockResolvedValueOnce(Response.json([{ ref: "refs/heads/codex/task", object: { type: "commit", sha: remote } }]))
  await restarted.automatic()
  const synced = await (await restarted.fetch(request("GET"))).json() as WorkspaceSyncStatus
  await restarted.automatic()
  expect(await (await restarted.fetch(request("GET"))).json()).toMatchObject({ syncedAt: synced.syncedAt, result: { outcome: "current" } })
  expect(f.requests).toHaveLength(1)
  await restarted.fetch(request("PUT", { mode: "manual" }))
  expect(f.schedule.cancelled).toBe(1)
  expect(await restarted.automatic()).toBeUndefined()
  f.gitHost.binding.bindingID = crypto.randomUUID()
  expect(await (await restarted.fetch(request("GET"))).json()).toEqual({ mode: "manual", syncedAt: null, result: null })
  await restarted.fetch(request("PUT", { mode: "keep-synced" }))
  await restarted.clear()
  expect(await (await restarted.fetch(request("GET"))).json()).toMatchObject({ mode: "manual" })
})
