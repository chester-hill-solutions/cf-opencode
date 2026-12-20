import { describe, expect, it, vi } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { driveConversationJobs } from "./helpers/conversation-jobs"
import { deriveWorkspaceKey } from "@chester-hill-solutions/vault/core"
import { decryptBytes, encryptBytes } from "../src/archive-crypto"
import type { Conversation } from "../src/conversation"
import type { ConversationCheckpoints } from "../src/conversation/checkpoints"
import type { ConversationState } from "../src/state"
import type { MessageInfo } from "../src/messages"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { runtimeCache } from "./helpers/runtime-cache"

/**
 * Split checkpoints keep the workspace and harness state in separate R2
 * objects. The manifest names both; restore writes each archive back to its
 * own root, never across them.
 */

const WORKSPACE = new TextEncoder().encode("workspace-archive-v1")
const STATE = new TextEncoder().encode("state-archive-v1")

// Each completed prompt appends an execution. Restore must not renumber earlier
// events because the session retains its usage cursor across checkpoints.
function sessionLog(history: MessageInfo[], url: URL) {
  const sessionID = "ses_1"
  const events = history.filter(message => message.type === "assistant").flatMap((message, index) => {
    const event = (offset: number, type: string, data = {}) => ({
      id: `evt_${message.id}_${offset}`, type, created: message.time?.completed,
      durable: { aggregateID: sessionID, seq: 3 * index + offset, version: 1 },
      data: { sessionID, ...data },
    })
    return [
      event(1, "session.execution.started"),
      event(2, "session.step.ended", {
        assistantMessageID: message.id, cost: message.cost, finish: message.finish, tokens: { input: 0, output: 0 },
      }),
      event(3, "session.execution.succeeded"),
    ]
  })
  const after = Number(url.searchParams.get("after") ?? 0)
  const rows = [...events.slice(after), { type: "log.synced", aggregateID: sessionID, seq: events.length }]
  return new Response(rows.map(row => `data: ${JSON.stringify(row)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  })
}

function fakeContainer(options: { changingWorkspace?: boolean; changingState?: boolean } = {}) {
  let initialized = true
  const history: MessageInfo[] = []
  const restores: Array<{ part: string; body: string }> = []
  const controls: string[] = []
  let workspaceRevision = 0
  let stateRevision = 0

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    })

  function stateArchive(since: string | null) {
    if (options.changingState) stateRevision++
    if (since === "state-fp-1" && !options.changingState) {
      return new Response(null, {
        status: 204,
        headers: { "x-state-fingerprint": "state-fp-1" },
      })
    }
    return new Response(STATE.slice(), {
      headers: {
        "content-type": "application/gzip",
        "content-length": String(STATE.byteLength),
        "x-state-fingerprint": options.changingState
          ? `state-fp-${stateRevision}`
          : "state-fp-1",
      },
    })
  }

  function workspaceArchive(since: string | null) {
    if (options.changingWorkspace) workspaceRevision++
    if (since === "workspace-fp-1") {
      if (!options.changingWorkspace) {
        return new Response(null, { status: 204, headers: { "x-aboiteau-checkpoint": "split" } })
      }
    }
    return new Response(WORKSPACE.slice(), {
      headers: {
        "content-type": "application/gzip",
        "content-length": String(WORKSPACE.byteLength),
        "x-workspace-fingerprint": options.changingWorkspace
          ? `workspace-fp-${workspaceRevision}`
          : "workspace-fp-1",
        "x-aboiteau-checkpoint": "split",
      },
    })
  }

  async function control(request: Request, url: URL) {
    controls.push(`${request.method} ${url.pathname}${url.search}`)
    if (url.pathname === "/status") return json({ initialized })
    if (url.pathname === "/configure") return json({ ok: true })

    if (url.pathname === "/start") return json(accountingPolicyStart)
    if (url.pathname === "/restore" && request.method === "POST") {
      restores.push({
        part: url.searchParams.get("part") ?? "workspace",
        body: await request.text(),
      })
      initialized = true
      return json({ ok: true })
    }
    if (url.pathname === "/checkpoint") {
      const part = url.searchParams.get("part")
      const since = url.searchParams.get("since")
      return part === "state" ? stateArchive(since) : workspaceArchive(since)
    }
    return json({ error: "not found" }, 404)
  }

  async function session(request: Request, url: URL) {
    if (url.pathname === "/api/session/ses_1") return json({ data: { id: "ses_1" } })
    if (url.pathname === "/api/session" && request.method === "POST") {
      return json({ data: { id: "ses_1" } })
    }
    if (url.pathname === "/api/session/ses_1/model") return new Response(null, { status: 204 })
    if (url.pathname === "/api/session/ses_1/prompt") {
      // A restored session must answer beyond the previous turn's assistant baseline.
      const turn = history.length / 2 + 1
      const now = Date.now()
      const { text } = await request.json<{ text: string }>()
      history.push(
        { id: `u${turn}`, type: "user", content: [{ type: "text", text }] },
        {
          id: `a${turn}`, type: "assistant", time: { created: now - 1, completed: now },
          finish: "stop", cost: 0, content: [{ type: "text", text: `done ${turn}` }],
        },
      )
      return json({ data: {} })
    }
    if (url.pathname === "/api/session/ses_1/context") return json({ data: history })
    if (url.pathname === "/api/experimental/session/ses_1/log") return sessionLog(history, url)
    if (url.pathname === "/api/session/ses_1/permission") return json({ data: [] })
    return json({ error: "not found" }, 404)
  }

  const transport = (port: number) => ({
    async fetch(input: Request | string | URL): Promise<Response> {
      const request = input instanceof Request ? input : new Request(input)
      const url = new URL(request.url)
      if (port === 4001) return control(request, url)
      if (url.pathname === "/api/config") return json(accountingPolicyConfig)
      if (url.pathname === "/api/event") return new Response("", { status: 200 })
      return session(request, url)
    },
  })

  return {
    transport,
    restores,
    controls,
    stop: () => {
      initialized = false
    },
  }
}

type TestConversation = Pick<Conversation, "fetch" | "alarm">

async function send(instance: TestConversation, text: string, status = 200) {
  const response = await instance.fetch(
    new Request("https://conversation/message", {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  )
  expect(response.status).toBe(status)
  const receipt = await response.json<{ turn: { id: string } }>()
  expect(receipt).toMatchObject({ ok: true, turn: { id: expect.any(String) } })
  if (status === 202) expect(receipt).toMatchObject({ queued: true, turn: { state: "queued" } })
  return receipt.turn.id
}

async function expectSettled(storage: DurableObjectStorage, id: string, outcome: "completed" | "cancelled") {
  const state = await storage.get<ConversationState>("state")
  expect(state?.turns?.find(turn => turn.id === id)?.state).toBe(outcome)
  expect(state?.phase).toBe("idle")
  expect(state?.queue ?? []).toEqual([])
  expect(state?.lifecycleJobError).toBeUndefined()
  expect(storage.sql.exec(
    "SELECT id FROM cf_agents_jobs WHERE capability = 'conversation-jobs' AND id IN ('turn:observe', 'admission:retry', 'recovery:wake', 'checkpoint:retry')",
  ).toArray()).toEqual([])
}

async function completeTurn(instance: TestConversation, storage: DurableObjectStorage, text: "hello" | "again") {
  const id = await send(instance, text)
  await driveConversationJobs(instance, storage, ["turn:observe"])
  const state = await storage.get<ConversationState>("state")
  expect(state?.settlementError).toBeUndefined()
  expect(state?.lastReply).toBe(text === "again" ? "done 2" : "done 1")
  expect(state?.turnCompletion).toMatchObject({
    turnID: id, outcome: "completed", assistantMessageID: text === "again" ? "a2" : "a1",
  })
  // Flush the now-stale recovery and observation wakes only after the turn has finished.
  await driveConversationJobs(instance, storage, ["turn:observe", "recovery:wake"])
  await expectSettled(storage, id, "completed")
}

describe("split checkpoints", () => {
  it("prunes exact checkpoint basenames across pages while retaining active old parts", async () => {
    const stub = env.CONVERSATION.getByName("C1:split-prune-pages")
    const list = env.CHECKPOINTS.list.bind(env.CHECKPOINTS)
    let prunePageCount = 0
    const listSpy = vi.spyOn(env.CHECKPOINTS, "list").mockImplementation((options) => {
      prunePageCount++
      return list({ ...options, limit: Math.min(options?.limit ?? 1000, 5) })
    })
    let keys: { prefix: string; workspaces: string[]; states: string[]; unknown: string; enumerated: string[] }
    try {
      keys = await runInDurableObject(stub, async (instance, state) => {
        const prefix = `workspaces/${state.id.toString()}/`
        const workspaces = Array.from({ length: 7 }, (_, i) => `${prefix}workspace-${100 + i}.tar.gz`)
        const states = Array.from({ length: 7 }, (_, i) => `${prefix}state-${100 + i}.tar.gz`)
        for (const key of [...workspaces, ...states]) await env.CHECKPOINTS.put(key, "part")
        // A small real R2 page size forces pagination without a thousand writes.
        const unknown = `${prefix}backup-workspace-101.tar.gz`
        await env.CHECKPOINTS.put(unknown, "unknown")
        for (let i = 0; i < 11; i++) {
          await env.CHECKPOINTS.put(`${prefix}foreign-${String(i).padStart(4, "0")}`, "foreign")
        }
        await state.storage.put("state", {
          checkpointManifest: {
            workspace: { key: workspaces[0]!, size: 1, encrypted: false },
            state: { key: states[0]!, size: 1, encrypted: false },
            createdAt: 100,
          },
        })
        const checkpoints = (instance as unknown as { checkpoints: { prune(): Promise<void>; objects(): Promise<{ key: string }[]> } }).checkpoints
        const enumerated = await checkpoints.objects()
        expect(prunePageCount).toBeGreaterThan(1)
        prunePageCount = 0
        await checkpoints.prune()
        return { prefix, workspaces, states, unknown, enumerated: enumerated.map(({ key }) => key) }
      })
    } finally {
      listSpy.mockRestore()
    }
    expect(prunePageCount).toBeGreaterThan(1)
    expect(keys.enumerated).toHaveLength(26)
    expect(new Set(keys.enumerated).size).toBe(26)

    const all = await runInDurableObject(stub, async (_instance, state) => {
      const prefix = `workspaces/${state.id.toString()}/`
      let cursor: string | undefined
      const found: string[] = []
      do {
        const page = await env.CHECKPOINTS.list({ prefix, cursor })
        found.push(...page.objects.map(({ key }) => key))
        cursor = page.truncated ? page.cursor : undefined
      } while (cursor)
      return found
    })
    expect(all.filter((key) => keys.workspaces.includes(key))).toEqual([
      keys.workspaces[0], ...keys.workspaces.slice(2),
    ])
    expect(all.filter((key) => keys.states.includes(key))).toEqual([
      keys.states[0], ...keys.states.slice(2),
    ])
    expect(all).toContain(keys.unknown)
    expect(all).toHaveLength(11 + 1 + 12)
  })

  it("retains both parts of the newest manifest after six split generations", async () => {
    const stub = env.CONVERSATION.getByName("C1:split-prune-newest-manifest")
    const result = await runInDurableObject(stub, async (instance, state) => {
      const prefix = `workspaces/${state.id.toString()}/`
      const workspaceKey = `${prefix}workspace-1005.tar.gz`
      const stateKey = `${prefix}state-1005.tar.gz`
      const workspaces = [
        ...Array.from({ length: 5 }, (_, i) => `${prefix}workspace-${1000 + i}.tar.gz`),
        workspaceKey,
      ]
      const states = [
        ...Array.from({ length: 5 }, (_, i) => `${prefix}state-${1000 + i}.tar.gz`),
        stateKey,
      ]
      if (!env.VAULT_MASTER_KEY) throw new Error("Missing fixture key")
      const material = await deriveWorkspaceKey(env.VAULT_MASTER_KEY, "default")
      const part = await encryptBytes(WORKSPACE, material)
      for (const key of [...workspaces, ...states]) {
        await env.CHECKPOINTS.put(key, part, { customMetadata: { encrypted: "1" } })
      }
      await state.storage.put("state", {
        checkpointManifest: {
          workspace: { key: workspaceKey, size: part.byteLength, encrypted: true },
          state: { key: stateKey, size: part.byteLength, encrypted: true },
          createdAt: 1005,
        },
      })
      const checkpoints = (instance as unknown as {
        checkpoints: {
          prune(): Promise<void>
          latest(): Promise<{ workspace: { key: string }; state: { key: string } | null; split: boolean } | null>
        }
      }).checkpoints
      await checkpoints.prune()
      const latest = await checkpoints.latest()
      const listed = await env.CHECKPOINTS.list({ prefix })
      return { listed: listed.objects.map(({ key }) => key), latest }
    })

    // The newest manifest names both parts; pruning must not treat either as legacy.
    expect(result.latest?.split).toBe(true)
    expect(result.latest?.workspace.key).toBe(result.listed.find((key) => key.includes("/workspace-1005.")))
    expect(result.latest?.state?.key).toBe(result.listed.find((key) => key.includes("/state-1005.")))
    expect(result.listed.some((key) => key.includes("/workspace-1000."))).toBe(false)
    expect(result.listed.some((key) => key.includes("/state-1000."))).toBe(false)
    expect(result.listed).toHaveLength(10)
  })

  it("retains the recorded legacy checkpoint alongside the newest five workspaces", async () => {
    const stub = env.CONVERSATION.getByName("C1:legacy-checkpoint-prune")
    const result = await runInDurableObject(stub, async (instance, state) => {
      const prefix = `workspaces/${state.id.toString()}/`
      const activeKey = `${prefix}workspace-100.tar.gz`
      const newerKeys = Array.from({ length: 7 }, (_, i) => `${prefix}workspace-${200 + i}.tar.gz`)
      for (const key of [activeKey, ...newerKeys]) await env.CHECKPOINTS.put(key, "legacy")
      await state.storage.put("state", { checkpointKey: activeKey })
      const checkpoints = (instance as unknown as {
        checkpoints: { prune(): Promise<void>; latest(): Promise<{ workspace: { key: string } } | null> }
      }).checkpoints
      await checkpoints.prune()
      const latest = await checkpoints.latest()
      const listed = await env.CHECKPOINTS.list({ prefix })
      return { activeKey, newerKeys, latestKey: latest?.workspace.key, retained: listed.objects.map(({ key }) => key) }
    })
    expect(result.latestKey).toBe(result.activeKey)
    expect(result.retained.sort()).toEqual([result.activeKey, ...result.newerKeys.slice(2)].sort())
  })

  it("keeps one unchanged state across six newer workspace archives", async () => {
    const stub = env.CONVERSATION.getByName("C1:split-six-workspaces")
    const fake = fakeContainer({ changingWorkspace: true })
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000)
    try {
      const result = await runInDurableObject(stub, async (instance, state) => {
        instance.transport = fake.transport
        const checkpoint = (instance as unknown as { checkpoints: { capture(): Promise<boolean> } }).checkpoints.capture.bind(
          (instance as unknown as { checkpoints: object }).checkpoints,
        )
        const saved: string[] = []
        for (let i = 0; i < 7; i++) {
          now.mockReturnValue(10_000 + i)
          // The fixture returns changing workspace content each time; state
          // content is unchanged after its first archive.
          await checkpoint()
          saved.push((await state.storage.get<ConversationState>("state"))!.checkpointManifest!.workspace.key)
        }
        return {
          prefix: `workspaces/${state.id.toString()}/`,
          manifest: (await state.storage.get<ConversationState>("state"))!.checkpointManifest!,
          saved,
        }
      })
      expect(result.saved).toHaveLength(7)
      expect(new Set(result.saved).size).toBe(7)
      expect(result.manifest.state?.key).toContain("state-10000.tar.gz")
      expect(fake.controls.filter((entry) => entry.includes("part=state"))).toHaveLength(7)
      const listed = await env.CHECKPOINTS.list({ prefix: result.prefix })
      expect(listed.objects.filter(({ key }) => key.includes("/workspace-")).length).toBe(5)
      expect(listed.objects.filter(({ key }) => key.includes("/state-")).length).toBe(1)
    } finally {
      now.mockRestore()
    }
  })

  it("keeps one unchanged workspace across six newer state archives", async () => {
    const stub = env.CONVERSATION.getByName("C1:split-six-states")
    const fake = fakeContainer({ changingState: true })
    const now = vi.spyOn(Date, "now").mockReturnValue(20_000)
    try {
      const result = await runInDurableObject(stub, async (instance, state) => {
        instance.transport = fake.transport
        const checkpoint = (instance as unknown as { checkpoints: { capture(): Promise<boolean> } }).checkpoints.capture.bind(
          (instance as unknown as { checkpoints: object }).checkpoints,
        )
        const saved: string[] = []
        for (let i = 0; i < 7; i++) {
          now.mockReturnValue(20_000 + i)
          await checkpoint()
          saved.push((await state.storage.get<ConversationState>("state"))!.checkpointManifest!.state!.key)
        }
        return {
          prefix: `workspaces/${state.id.toString()}/`,
          manifest: (await state.storage.get<ConversationState>("state"))!.checkpointManifest!,
          saved,
        }
      })
      expect(result.saved).toHaveLength(7)
      expect(new Set(result.saved).size).toBe(7)
      expect(result.manifest.workspace.key).toContain("workspace-20000.tar.gz")
      expect(fake.controls.filter((entry) => entry.includes("part=workspace"))).toHaveLength(7)
      const listed = await env.CHECKPOINTS.list({ prefix: result.prefix })
      expect(listed.objects.filter(({ key }) => key.includes("/workspace-")).length).toBe(1)
      expect(listed.objects.filter(({ key }) => key.includes("/state-")).length).toBe(5)
    } finally {
      now.mockRestore()
    }
  })

  it("fails preflight when either manifest part is missing before restore or startup", async () => {
    for (const missing of ["workspace", "state"] as const) {
      const stub = env.CONVERSATION.getByName(`C1:missing-${missing}-part`)
      const fake = fakeContainer()
      const result = await runInDurableObject(stub, async (instance, state) => {
        const prefix = `workspaces/${state.id.toString()}/`
        const workspace = `${prefix}workspace-200.tar.gz`
        const stateKey = `${prefix}state-200.tar.gz`
        if (missing !== "workspace") await env.CHECKPOINTS.put(workspace, WORKSPACE)
        if (missing !== "state") await env.CHECKPOINTS.put(stateKey, STATE)
        await state.storage.put("state", {
          phase: "idle",
          checkpointManifest: {
            workspace: { key: workspace, size: WORKSPACE.byteLength, encrypted: false },
            state: { key: stateKey, size: STATE.byteLength, encrypted: false },
            createdAt: 200,
          },
        })
        instance.transport = fake.transport
        fake.stop()
        // The queue receipt omits the reason. Check the real preflight rejection.
        const { checkpoints } = instance as unknown as { checkpoints: ConversationCheckpoints }
        const latest = vi.spyOn(checkpoints, "latest")
        try {
          const id = await send(instance, "hello", 202)
          const key = missing === "workspace" ? workspace : stateKey
          await expect(latest.mock.results[0]?.value).rejects.toThrow(`checkpoint manifest ${missing} is missing: ${key}`)
          const cancelled = await instance.fetch(new Request(`https://conversation/turns/${id}/cancel`, { method: "POST" }))
          expect(cancelled.status).toBe(202)
          expect(await cancelled.json()).toMatchObject({ ok: true, cancellation: { queuedCleared: true, settled: true } })
          await driveConversationJobs(instance, state.storage, ["admission:retry", "recovery:wake"])
          await expectSettled(state.storage, id, "cancelled")
        } finally {
          latest.mockRestore()
        }
        return fake.controls
      })
      expect(result.some((call) => /\/(restore|configure|start)(\?|$)/.test(call))).toBe(false)
    }
  })

  it("authenticates split archives before the workspace restore can replace files", async () => {
    const stub = env.CONVERSATION.getByName("C1:corrupt-state-before-restore")
    const fake = fakeContainer()
    await runInDurableObject(stub, async (instance, state) => {
      instance.transport = fake.transport
      await completeTurn(instance, state.storage, "hello")
      const manifest = (await state.storage.get<ConversationState>("state"))?.checkpointManifest
      if (!manifest?.state) throw new Error("Missing split checkpoint")
      const stored = await env.CHECKPOINTS.get(manifest.state.key)
      if (!stored) throw new Error("Missing state archive")
      const corrupted = new Uint8Array(await stored.arrayBuffer())
      const last = corrupted.at(-1)
      if (last === undefined) throw new Error("Empty fixture")
      corrupted[corrupted.length - 1] = last ^ 1
      await env.CHECKPOINTS.put(manifest.state.key, corrupted, {
        customMetadata: stored.customMetadata,
      })

      fake.stop()
      fake.controls.length = 0
      fake.restores.length = 0
      runtimeCache(instance).pauseServer()
      const { checkpoints } = instance as unknown as { checkpoints: ConversationCheckpoints }
      const latest = vi.spyOn(checkpoints, "latest")
      try {
        await send(instance, "again", 202)
        await expect(latest.mock.results[0]?.value).rejects.toThrow()
      } finally {
        latest.mockRestore()
      }
      expect(fake.controls.some((call) => /\/(restore|configure|start)(\?|$)/.test(call))).toBe(false)
    })
  })

  it("restores an intentionally stateless manifest and a recorded legacy archive", async () => {
    const statelessStub = env.CONVERSATION.getByName("C1:stateless-checkpoint")
    const statelessFake = fakeContainer()
    const stateless = await runInDurableObject(statelessStub, async (instance, state) => {
      const key = `workspaces/${state.id.toString()}/workspace-300.tar.gz`
      await env.CHECKPOINTS.put(key, WORKSPACE)
      await state.storage.put("state", {
        phase: "idle",
        checkpointManifest: {
          workspace: { key, size: WORKSPACE.byteLength, encrypted: false },
          createdAt: 300,
        },
      })
      instance.transport = statelessFake.transport
      statelessFake.stop()
      await completeTurn(instance, state.storage, "hello")
      return statelessFake.restores.map(({ part }) => part)
    })
    expect(stateless).toEqual(["workspace"])

    const legacyStub = env.CONVERSATION.getByName("C1:recorded-legacy-checkpoint")
    const legacyFake = fakeContainer()
    const legacy = await runInDurableObject(legacyStub, async (instance, state) => {
      const key = `workspaces/${state.id.toString()}/workspace-301.tar.gz`
      await env.CHECKPOINTS.put(key, WORKSPACE)
      await state.storage.put("state", { phase: "idle", checkpointKey: key })
      instance.transport = legacyFake.transport
      legacyFake.stop()
      await completeTurn(instance, state.storage, "hello")
      return legacyFake.restores.map(({ part, body }) => ({ part, body }))
    })
    expect(legacy).toEqual([{ part: "workspace", body: new TextDecoder().decode(WORKSPACE) }])
  })

  it("ignores unrecorded names and pre-manifest numeric or fixed-key archives", async () => {
    const unknownStub = env.CONVERSATION.getByName("C1:unrecorded-split-name")
    const unknownFake = fakeContainer()
    const unknown = await runInDurableObject(unknownStub, async (instance, state) => {
      await env.CHECKPOINTS.put(`workspaces/${state.id.toString()}/workspace-400.tar.gz`, WORKSPACE)
      instance.transport = unknownFake.transport
      unknownFake.stop()
      await completeTurn(instance, state.storage, "hello")
      return unknownFake.restores
    })
    expect(unknown).toEqual([])

    for (const [name, key] of [
      ["numeric-legacy-name", (id: string) => `workspaces/${id}/401.tar.gz`],
      ["fixed-legacy-key", (id: string) => `workspaces/${id}.tar.gz`],
    ] as const) {
      const stub = env.CONVERSATION.getByName(`C1:${name}`)
      const fake = fakeContainer()
      const restored = await runInDurableObject(stub, async (instance, state) => {
        await env.CHECKPOINTS.put(key(state.id.toString()), WORKSPACE)
        instance.transport = fake.transport
        fake.stop()
        await completeTurn(instance, state.storage, "hello")
        return fake.restores.map(({ part }) => part)
      })
      expect(restored).toEqual([])
    }
  })

  it("stores both archives plus a manifest and restores each to its own root", async () => {
    const stub = env.CONVERSATION.getByName("C1:split-checkpoint")
    const fake = fakeContainer()

    const checkpointed = await runInDurableObject(stub, async (instance, state) => {
      instance.transport = fake.transport
      await completeTurn(instance, state.storage, "hello")
      return {
        stored: await state.storage.get<ConversationState>("state"),
        prefix: `workspaces/${state.id.toString()}/`,
      }
    })

    const manifest = checkpointed.stored?.checkpointManifest
    expect(manifest?.workspace.key).toContain("/workspace-")
    expect(manifest?.state?.key).toContain("/state-")
    expect(manifest?.fingerprint).toBe("workspace-fp-1")
    expect(manifest?.stateFingerprint).toBe("state-fp-1")

    const listed = await env.CHECKPOINTS.list({ prefix: checkpointed.prefix })
    expect(listed.objects.map((entry) => entry.key).sort()).toEqual(
      [manifest!.workspace.key, manifest!.state!.key].sort(),
    )

    // Both objects are framed ciphertext under the tenant key.
    const key = await deriveWorkspaceKey(env.VAULT_MASTER_KEY!, "default")
    const workspace = await env.CHECKPOINTS.get(manifest!.workspace.key)
    const stateObject = await env.CHECKPOINTS.get(manifest!.state!.key)
    expect(
      await decryptBytes(new Uint8Array(await workspace!.arrayBuffer()), key),
    ).toEqual(WORKSPACE)
    expect(
      await decryptBytes(new Uint8Array(await stateObject!.arrayBuffer()), key),
    ).toEqual(STATE)

    // Force the next start to take the restore path.
    await runInDurableObject(stub, async (instance, state) => {
      instance.transport = fake.transport
      fake.stop()
      runtimeCache(instance).pauseServer()
      await completeTurn(instance, state.storage, "again")
    })

    expect(fake.restores.map((entry) => entry.part)).toEqual(["workspace", "state"])
    expect(fake.restores[0]!.body).toBe(new TextDecoder().decode(WORKSPACE))
    expect(fake.restores[1]!.body).toBe(new TextDecoder().decode(STATE))
  })

  it("re-archives a deleted state part without re-uploading the workspace", async () => {
    const stub = env.CONVERSATION.getByName("C1:split-rearchive")
    const fake = fakeContainer()

    const first = await runInDurableObject(stub, async (instance, state) => {
      instance.transport = fake.transport
      await completeTurn(instance, state.storage, "hello")
      return (await state.storage.get<ConversationState>("state"))?.checkpointManifest
    })
    expect(first?.state).toBeTruthy()

    await env.CHECKPOINTS.delete(first!.state!.key)

    const second = await runInDurableObject(stub, async (instance, state) => {
      instance.transport = fake.transport
      await (instance as unknown as { checkpoints: { capture(): Promise<boolean> } }).checkpoints.capture()
      return (await state.storage.get<ConversationState>("state"))?.checkpointManifest
    })

    expect(second!.workspace.key).toBe(first!.workspace.key)
    expect(second!.state!.key).not.toBe(first!.state!.key)
    expect(await env.CHECKPOINTS.head(second!.state!.key)).toBeTruthy()
  })
})
