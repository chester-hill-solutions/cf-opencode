import assert from "node:assert/strict"
import type { Locator, Page, Route } from "playwright"

export type OlderRead = (route: Route, id: string, reply: boolean, json: Record<string, unknown>) => Promise<void>
type Fixture = { olderRead: OlderRead | undefined }
type Screenshot = (page: Page, label: string) => Promise<void>

function delayedHistory(manual: boolean) {
  const prompts = Promise.withResolvers<void>()
  const replies = Promise.withResolvers<void>()
  const failure = Promise.withResolvers<void>()
  const last = Promise.withResolvers<void>()
  let attempts = 0
  const read: OlderRead = async (route, id, reply, json) => {
    if (!reply) {
      await prompts.promise
      return route.fulfill({ json })
    }
    if (id === "old3" && !manual && attempts++ === 0) {
      await failure.promise
      return route.fulfill({ status: 503, json: { error: "Reply unavailable" } })
    }
    await (id === "old3" ? last : replies).promise
    const text = "Earlier result " + id + ". Check the order of events before retrying the request.".repeat(6)
    return route.fulfill({ json: { ...json, reply: text } })
  }
  return { read, prompts, replies, failure, last }
}

// The load button disappears above the log, so use screen coordinates throughout.
async function position(log: Locator, key?: string) {
  return log.evaluate(async (box, key) => {
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
    const bounds = box.getBoundingClientRect()
    const row = Array.from(box.querySelectorAll<HTMLElement>("[data-message-id]")).find(node => {
      if (key) return node.dataset.messageId === key
      const rect = node.getBoundingClientRect()
      return rect.bottom > bounds.top && rect.top < bounds.bottom
    })
    if (!row?.dataset.messageId) throw new Error("Missing message anchor")
    return { key: row.dataset.messageId, top: row.getBoundingClientRect().top, viewport: bounds.top, height: box.scrollHeight }
  }, key)
}

async function order(log: Locator) {
  const ids = await log.locator("[data-message-id]").evaluateAll(rows => rows.map(row => row.getAttribute("data-message-id")))
  assert.deepEqual(ids, ["old6", "old5", "old4", "old3", "old2", "old1", "first", "second"])
}

export async function wheelToPartial(page: Page, log: Locator, key: string) {
  const row = await position(log, key)
  await log.hover()
  await page.mouse.wheel(0, Math.round(row.top - row.viewport) + 24)
  await page.waitForFunction(key => {
    const box = document.querySelector(".chat-viewport")
    const earlier = box?.querySelector(`[data-message-id="${key}"]`)
    return box && earlier && Math.abs(earlier.getBoundingClientRect().top - box.getBoundingClientRect().top + 24) <= 2
  }, key)
  const partial = await position(log)
  assert.equal(partial.key, key)
  assert(partial.top < partial.viewport)
  return partial
}

export async function verifyPrepend(page: Page, state: Fixture, check: Screenshot, atBottom: (page: Page) => Promise<void>) {
  const log = page.getByRole("log", { name: "Messages" })
  const jump = page.getByRole("button", { name: "Jump to latest" })
  const loading = log.getByText(/^Loading (reply|message)…$/)
  const drift: Record<string, number> = {}
  for (const manual of [false, true]) {
    await page.reload()
    await log.getByText("Earlier result old2").waitFor()
    await loading.first().waitFor({ state: "detached" })
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    await log.press("Home")
    await jump.waitFor()
    let anchor = await position(log)
    assert.equal(await log.evaluate(box => box.scrollTop), 0)
    assert.equal(anchor.key, "old2")
    if (manual) anchor = await wheelToPartial(page, log, "old2")
    const sample = async (phase: string) => {
      const label = (manual ? "wheel-" : "prepend-") + phase
      const current = await position(log, anchor.key)
      drift[label] = current.top - anchor.top
      await check(page, label)
      return current.height
    }
    await sample("before")
    const gates = delayedHistory(manual)
    state.olderRead = gates.read
    try {
      await page.getByRole("button", { name: "Load earlier messages" }).press("Enter")
      await loading.nth(7).waitFor()
      const placeholders = await sample("loading")
      if (manual) {
        await log.press("Home")
        anchor = await position(log)
        assert.equal(anchor.key, "old6")
        assert.equal(await log.evaluate(box => box.scrollTop), 0)
        await sample("home")
      }
      gates.prompts.resolve()
      await log.getByText("Loading message…").first().waitFor({ state: "detached" })
      const prompts = await sample("prompts")
      assert(prompts > placeholders)
      if (manual) {
        assert.equal(await log.evaluate(box => box.scrollTop), 0)
        anchor = await wheelToPartial(page, log, "old3")
        await sample("partial")
      }
      gates.replies.resolve()
      await loading.nth(1).waitFor({ state: "detached" })
      const replies = await sample("replies")
      assert(replies > prompts)
      if (manual) {
        await jump.press("Enter")
        await jump.waitFor({ state: "hidden" })
        await atBottom(page)
      } else {
        gates.failure.resolve()
        const retry = log.getByRole("button", { name: "Retry reply" })
        await retry.waitFor()
        await order(log)
        await sample("failed")
        // Activate the real retry without Playwright scrolling an off-screen button into view.
        await retry.evaluate(node => node.focus({ preventScroll: true }))
        await Promise.all([page.waitForRequest(/\/turns\/old3\/reply$/), page.keyboard.press("Enter")])
        await sample("retry")
      }
      gates.last.resolve()
      await log.getByText(/^Earlier result old3\./).waitFor()
      await loading.first().waitFor({ state: "detached" })
      await order(log)
      if (manual) {
        await atBottom(page)
        assert(await jump.isHidden())
        assert(await log.evaluate(box => box.scrollHeight) > replies)
        await check(page, "wheel-follow")
      } else await sample("settled")
    } finally {
      state.olderRead = undefined
      for (const gate of [gates.prompts, gates.replies, gates.failure, gates.last]) gate.resolve()
    }
  }
  console.log("Chat message drift in CSS px", page.viewportSize()?.width, drift)
  assert(Object.values(drift).every(value => Math.abs(value) <= 2), "Chat message moved more than 2 CSS px")
}
