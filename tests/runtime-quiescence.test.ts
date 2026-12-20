import { describe, expect, test } from "bun:test"
import { fakeClient, type ClientOptions } from "./fixtures/runtime-quiescence"
import {
  proveRuntimeQuiescence,
  RuntimeQuiescenceError,
} from "../src/runtime-quiescence"
import { hashOperatorQuiescence } from "../src/operator-reconciliation"

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe("proveRuntimeQuiescence", () => {
  test("waits for native cleanup before reading session and proves an empty session", async () => {
    const gate = deferred<void>()
    let waitStarted!: () => void
    const started = new Promise<void>((resolve) => { waitStarted = resolve })
    const { client, calls } = fakeClient({
      wait: async () => { waitStarted(); await gate.promise },
      afterWait: () => {},
      forms: [{ id: "f1", sessionID: "ses_1" }],
      formDetails: { f1: { id: "f1", sessionID: "ses_1", state: { status: "answered" } } },
    })
    const resultPromise = proveRuntimeQuiescence({ client, sessionID: "ses_1", getRuntimeGeneration: async () => "gen-7" })
    await started
    expect(calls).toEqual(["wait"])
    gate.resolve()
    const result = await resultPromise
    expect(calls).toEqual(["wait", "session.get", "context", "inbox", "permissions", "forms.list", "forms.get:f1"])
    expect(result.proof).toMatchObject({
      sessionID: "ses_1", runtimeGeneration: "gen-7", waited: true,
      inboxEmpty: true, permissionsEmpty: true, formsEmpty: true,
    })
    expect(result.proof.contextDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(result.digest).toBe(await hashOperatorQuiescence(result.proof))
    expect(result.session.id).toBe("ses_1")
    expect(result.context).toHaveLength(1)
  })

  test("rejects a runtime generation change across the proof", async () => {
    const { client } = fakeClient()
    let read = 0
    await expect(proveRuntimeQuiescence({
      client,
      sessionID: "ses_1",
      getRuntimeGeneration: async () => (++read === 1 ? "gen-a" : "gen-b"),
    })).rejects.toThrow("runtime generation changed")
  })

  test("fails closed on nonempty inbox, session permission, and pending form", async () => {
    const cases: ClientOptions[] = [
      { inbox: [{ id: "inbox1", sessionID: "ses_1", type: "user" }] },
      { permissions: { data: [{ id: "perm1", sessionID: "ses_1", action: "shell", resources: [] }] } },
      { forms: [{ id: "form1", sessionID: "ses_1" }], formDetails: { form1: { id: "form1", sessionID: "ses_1", state: { status: "pending" } } } },
    ]
    const expected = ["inbox is not empty", "pending permission", "pending form"]
    for (let i = 0; i < cases.length; i++) {
      const { client } = fakeClient(cases[i])
      await expect(proveRuntimeQuiescence({ client, sessionID: "ses_1", getRuntimeGeneration: async () => "gen" }))
        .rejects.toThrow(expected[i])
    }
  })

  test("rejects unreadable or mismatched session and unreadable native evidence", async () => {
    const cases: Array<[ClientOptions, string]> = [
      [{ session: { id: "ses_other", location: { directory: "/workspace" } } }, "did not match"],
      [{ fail: "context" }, "native quiescence evidence"],
      [{ fail: "inbox" }, "native quiescence evidence"],
      [{ fail: "permissions" }, "native quiescence evidence"],
      [{ fail: "forms" }, "native quiescence evidence"],
      [{ fail: "form.get", forms: [{ id: "f1", sessionID: "ses_1" }] }, "native quiescence evidence"],
    ]
    for (const [options, message] of cases) {
      const { client } = fakeClient(options)
      await expect(proveRuntimeQuiescence({ client, sessionID: "ses_1", getRuntimeGeneration: async () => "gen" }))
        .rejects.toThrow(message)
    }
  })

  test("times out a hung native wait and honors caller cancellation", async () => {
    const { client } = fakeClient({ wait: () => new Promise<void>(() => {}) })
    await expect(proveRuntimeQuiescence({
      client, sessionID: "ses_1", timeoutMs: 5, getRuntimeGeneration: async () => "gen",
    })).rejects.toBeInstanceOf(RuntimeQuiescenceError)

    const controller = new AbortController()
    controller.abort()
    await expect(proveRuntimeQuiescence({
      client, sessionID: "ses_1", signal: controller.signal, getRuntimeGeneration: async () => "gen",
    })).rejects.toThrow("cancelled")
  })

  test("requires a nonempty generation and matching proof session", async () => {
    const { client } = fakeClient()
    await expect(proveRuntimeQuiescence({ client, sessionID: "ses_1", getRuntimeGeneration: async () => " " }))
      .rejects.toThrow("generation is unavailable")
    await expect(proveRuntimeQuiescence({ client, sessionID: " ", getRuntimeGeneration: async () => "gen" }))
      .rejects.toThrow("session id is required")
  })
})
