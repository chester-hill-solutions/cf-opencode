import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RATE_LIMIT_MAX } from "../src/rate-limit"
import { provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { maintain, syntheticSignup } from "../scripts/standalone-install/host"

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
