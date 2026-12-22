import { duplicateActorLegacyMemory, legacyMemoryStore, serializeLegacyMemory } from "./fixtures/legacy-memory"
import { exerciseNotePolicy, exerciseNoteTransactions } from "./fixtures/memory-transactions"
import { expect, test } from "bun:test"
import { chmod, link, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  fixtureConversationKey, fixtureEnvironment, fixtureProfileName, readFixtureProfile, writeFixtureProfile,
} from "../scripts/standalone-install/fixture"
import { listen, openFixtureHost } from "../scripts/standalone-install/host"
import { provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"

async function state() {
  const directory = await mkdtemp(join(tmpdir(), "install-fixture-"))
  await chmod(directory, 0o700)
  await provisionStandaloneConversationStorage(directory)
  return directory
}

async function optIn<T>(run: () => Promise<T>) {
  const prior = process.env[fixtureEnvironment]
  process.env[fixtureEnvironment] = "1"
  try { return await run() }
  finally {
    if (prior === undefined) delete process.env[fixtureEnvironment]
    else process.env[fixtureEnvironment] = prior
  }
}

test("the rehearsal profile is owner-only, opt-in and refuses malformed or unsafe files", async () => {
  const directory = await state()
  try {
    const profile = writeFixtureProfile(directory)
    const path = join(directory, fixtureProfileName)
    expect(await readFile(path, "utf8")).toBe(JSON.stringify(profile))
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(await optIn(() => readFixtureProfile(directory))).toEqual(profile)
    await expect(readFixtureProfile(directory)).rejects.toThrow("opt-in")
    await chmod(path, 0o644)
    await expect(optIn(() => readFixtureProfile(directory))).rejects.toThrow("Unsafe")
    await chmod(path, 0o600)
    await writeFile(path, JSON.stringify({ ...profile, tenantID: "production" }), { mode: 0o600 })
    await expect(optIn(() => readFixtureProfile(directory))).rejects.toThrow("Invalid")
    await writeFile(path, JSON.stringify({ developerToken: profile.developerToken, readerToken: profile.developerToken }), { mode: 0o600 })
    await expect(optIn(() => readFixtureProfile(directory))).rejects.toThrow("Invalid")
    await writeFile(path, JSON.stringify(profile), { mode: 0o600 })
    const duplicate = join(directory, "duplicate.json")
    await link(path, duplicate)
    await expect(optIn(() => readFixtureProfile(directory))).rejects.toThrow("Unsafe fixture profile")
    await rm(duplicate)
    const target = join(directory, "target.json")
    await writeFile(target, JSON.stringify(profile), { mode: 0o600 })
    await rm(path)
    await symlink(target, path)
    await expect(optIn(() => readFixtureProfile(directory))).rejects.toThrow("Unsafe fixture profile")
    await rm(path)
    await chmod(directory, 0o755)
    await expect(optIn(() => readFixtureProfile(directory))).rejects.toThrow("Unsafe fixture state directory")
    await chmod(directory, 0o700)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

async function freePort() {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") })
  const port = probe.port
  await probe.stop(true)
  return port
}

async function fixtureListener() {
  const directory = await state()
  const address = "127.0.0.1:" + await freePort()
  const profile = writeFixtureProfile(directory)
  let host = await openFixtureHost(directory, profile, { address })
  let server = listen(host, address)
  const origin = "http://" + address
  const conversation = origin + "/api/conversations/" + encodeURIComponent(fixtureConversationKey())
  return {
    origin, address, profile, conversation,
    get memory() { return host.memory },
    async restart() {
      await server.stop(true)
      await host.close()
      host = await openFixtureHost(directory, profile, { address })
      server = listen(host, address)
    },
    async close() {
      await server.stop(true)
      await host.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

async function firstFrame(response: Response, timeoutMs = 2000) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error("Missing event stream")
  const timer = setTimeout(() => { void reader.cancel() }, timeoutMs)
  try {
    const chunk = await reader.read()
    if (chunk.done) throw new Error("Stream ended before a frame")
    return new TextDecoder().decode(chunk.value)
  } finally { clearTimeout(timer); await reader.cancel().catch(() => {}) }
}

test("the loopback listener refuses untrusted authority, foreign origins and bad credentials before streaming", async () => {
  const listener = await fixtureListener()
  try {
    const health = await fetch(listener.origin + "/health")
    expect(health.status).toBe(200)
    expect(await health.text()).toBe("ok")
    for (const header of ["forwarded", "x-forwarded-for", "x-real-ip", "cf-connecting-ip"]) {
      const response = await fetch(listener.origin + "/health", { headers: { [header]: "198.51.100.7" } })
      expect(response.status).toBe(403)
      await response.body?.cancel()
    }
    const foreign = await fetch(listener.origin + "/health", { headers: { origin: "https://untrusted.invalid" } })
    expect(foreign.status).toBe(403)
    await foreign.body?.cancel()
    const unauthorized = await fetch(listener.conversation + "/events")
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get("content-type")).not.toContain("event-stream")
    expect(await unauthorized.json()).toEqual({ error: "access denied" })
    const wrongBearer = await fetch(listener.conversation + "/events", {
      headers: { authorization: "Bearer " + "x".repeat(43) },
    })
    expect(wrongBearer.status).toBe(401)
    await wrongBearer.body?.cancel()
    const reader = { authorization: "Bearer " + listener.profile.readerToken }
    const writerOnly = await fetch(listener.conversation + "/messages", {
      method: "POST",
      headers: { ...reader, "content-type": "application/json" },
      body: JSON.stringify({ text: "synthetic prompt", idempotencyKey: "fixture" }),
    })
    expect(writerOnly.status).toBe(403)
    expect(await writerOnly.json()).toEqual({ error: "access denied" })
    const missing = await fetch(listener.origin + "/api/conversations/" +
      encodeURIComponent("tenant:other:agent:default:portable:session") + "/events", { headers: reader })
    expect(missing.status).toBe(404)
    await missing.body?.cancel()
  } finally { await listener.close() }
})

test("the disposable host replays the same import without restoring forgotten notes", async () => {
  const directory = await state()
  const profile = writeFixtureProfile(directory)
  const options = { legacyMemory: serializeLegacyMemory() }
  try {
    await expect(openFixtureHost(directory, profile, { legacyMemory: duplicateActorLegacyMemory })).rejects.toThrow()
    const first = await openFixtureHost(directory, profile, options)
    const { team, users } = legacyMemoryStore
    try {
      expect(await first.memory.context("ULEGACY1")).toEqual({ team, user: users.ULEGACY1 })
      const entry = users.ULEGACY1?.[0]
      if (!entry) throw new Error("Missing private fixture note")
      expect(await first.memory.forget({ scope: "user", index: 1, expectedId: entry.id }, "ULEGACY1"))
        .toEqual({ ok: true, entry })
    } finally { await first.close() }
    const reopened = await openFixtureHost(directory, profile, options)
    try { expect(await reopened.memory.context("ULEGACY1")).toEqual({ team, user: [] }) }
    finally { await reopened.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("the disposable host applies the shared cold note policy", async () => {
  const listener = await fixtureListener()
  try { await exerciseNotePolicy(listener.memory) } finally { await listener.close() }
})

test("an authorized reader streams SSE, disconnecting and restarting retain accepted work", async () => {
  const listener = await fixtureListener()
  try {
    const reader = { authorization: "Bearer " + listener.profile.readerToken }
    const developer = { authorization: "Bearer " + listener.profile.developerToken, "content-type": "application/json" }
    const submit = await fetch(listener.conversation + "/messages", {
      method: "POST", headers: developer,
      body: JSON.stringify({ text: "synthetic prompt", idempotencyKey: "fixture" }),
    })
    expect(submit.status).toBe(200)
    const receipt = await submit.json() as { ok: boolean; turn: { id: string; state: string } }
    expect(receipt).toMatchObject({ ok: true, turn: { state: "running" } })
    const stream = await fetch(listener.conversation + "/events", { headers: reader })
    expect(stream.status).toBe(200)
    expect(stream.headers.get("content-type")).toBe("text/event-stream")
    expect(await firstFrame(stream)).toContain(": connected")
    const status = await fetch(listener.conversation + "/turns/" + receipt.turn.id, { headers: reader })
    expect(status.status).toBe(200)
    const beforeRestart = await status.json()
    expect(beforeRestart).toMatchObject({ turn: { id: receipt.turn.id, state: "running" } })
    const previous = listener.memory
    const notes = await exerciseNoteTransactions(previous)
    const refused = await fetch(listener.conversation + "/memory", { headers: developer })
    expect(refused.status).toBe(404)
    await refused.body?.cancel()
    // Let the observation wake become due so restart exercises the fixture observer client.
    await new Promise(resolve => setTimeout(resolve, 2200))
    await listener.restart()
    await expect(previous.remember("team", "late")).rejects.toThrow()
    expect(await listener.memory.context("U1")).toEqual(notes)
    const retained = await fetch(listener.conversation + "/turns/" + receipt.turn.id, { headers: reader })
    expect(retained.status).toBe(200)
    expect(await retained.json()).toEqual(beforeRestart)
    const reconnected = await fetch(listener.conversation + "/events", { headers: { ...reader, "last-event-id": "0" } })
    expect(reconnected.status).toBe(200)
    expect(await firstFrame(reconnected)).toContain(": connected")
    expect((await fetch(listener.origin + "/health")).status).toBe(200)
  } finally { await listener.close() }
})

test("closing the listener releases its loopback port", async () => {
  const listener = await fixtureListener()
  await listener.close()
  await expect(fetch(listener.origin + "/health")).rejects.toThrow()
})
