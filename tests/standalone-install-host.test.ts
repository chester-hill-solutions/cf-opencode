import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RATE_LIMIT_MAX } from "../src/rate-limit"
import { provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { acquireInstanceLock, lockHolderAlive, maintain, syntheticSignup } from "../scripts/standalone-install/host"

test("several missed days coalesce once across SQLite closes and clock regression", async () => {
  const state = await mkdtemp(join(tmpdir(), "install-maintenance-"))
  try {
    await provisionStandaloneConversationStorage(state)
    const midnight = Date.UTC(2026, 0, 1)
    expect(await maintain(state, midnight)).toEqual({ recovered: false, maintenance: "due" })
    const restart = Date.UTC(2026, 0, 6, 12)
    expect(await maintain(state, restart)).toEqual({ recovered: true, maintenance: "catch-up" })
    expect((await maintain(state, midnight)).maintenance).toBe("current")
    expect((await maintain(state, restart)).maintenance).toBe("current")
    expect((await maintain(state, Date.UTC(2026, 0, 7))).maintenance).toBe("due")
  } finally {
    await rm(state, { recursive: true, force: true })
  }
})

test("the local synthetic signup probe stops before handing a denied message to EmailSender", async () => {
  let count = 0
  const status = await syntheticSignup({
    async send(message) {
      expect(message.to).toBe("fixture@example.invalid")
      count++
    },
  })
  expect(status).toBe(429)
  expect(count).toBe(RATE_LIMIT_MAX)
})

test("the service instance lock refuses a live holder, reclaims a dead one and fails closed on malformed bytes", async () => {
  const state = await mkdtemp(join(tmpdir(), "install-lock-"))
  const path = join(state, "serve.lock")
  const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)"], { stdout: "ignore", stderr: "ignore" })
  try {
    await writeFile(path, child.pid + " " + randomUUID() + "\n", { mode: 0o600 })
    await expect(acquireInstanceLock(state)).rejects.toThrow("Another instance owns this state directory")
    expect(await readdir(state)).toEqual(["serve.lock"])
    child.kill("SIGKILL")
    await child.exited
    const lock = await acquireInstanceLock(state)
    expect((await readFile(path, "utf8")).startsWith(process.pid + " ")).toBe(true)
    // A different token is left alone by release.
    await writeFile(path, child.pid + " " + randomUUID() + "\n", { mode: 0o600 })
    await lock.release()
    expect(await readFile(path, "utf8")).toContain(String(child.pid))
    await unlink(path)
    for (const contents of ["", "not a lock\n", "12 not-a-uuid\n"]) {
      await writeFile(path, contents, { mode: 0o600 })
      await expect(acquireInstanceLock(state)).rejects.toThrow("busy or unreadable")
      expect(await readdir(state)).toEqual(["serve.lock"])
    }
  } finally {
    child.kill("SIGKILL")
    await child.exited.catch(() => undefined)
    await rm(state, { recursive: true, force: true })
  }
})

test("PID 1 and this process are probed distinctly from an absent holder", () => {
  expect(lockHolderAlive(0)).toBe(false)
  expect(lockHolderAlive(Number.NaN)).toBe(false)
  expect(lockHolderAlive(process.pid)).toBe(false)
  expect(lockHolderAlive(1)).toBe(true)
})

