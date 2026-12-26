import assert from "node:assert/strict"
import type { Locator, Page } from "playwright"
import { wheelToPartial } from "./smoke-chat-prepend"

type Checks = {
  check(page: Page, label: string): Promise<void>
  atBottom(page: Page): Promise<void>
}

async function layout(log: Locator) {
  return log.evaluate(async box => {
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
    const dock = document.querySelector(".chat-dock")
    const load = box.previousElementSibling
    const text = box.querySelector(".chat-message p")
    if (!dock || !load || !text) throw new Error("Missing chat layout")
    const { width, height, top, bottom, right } = box.getBoundingClientRect()
    const rows = Array.from(box.querySelectorAll<HTMLElement>("[data-message-id]")).filter(row => {
      const rect = row.getBoundingClientRect()
      return rect.bottom > top && rect.top < bottom
    })
    return {
      width, height, top, bottom, right, load: load.getBoundingClientRect().height,
      dock: dock.getBoundingClientRect().height, dockTop: dock.getBoundingClientRect().top, dockRight: dock.getBoundingClientRect().right,
      dockOverflow: dock.scrollHeight - dock.clientHeight,
      first: rows[0]?.dataset.messageId, last: rows.at(-1)?.dataset.messageId,
      rowTop: rows[0]?.getBoundingClientRect().top, line: parseFloat(getComputedStyle(text).lineHeight),
      focused: document.activeElement === box && box.matches(":focus-visible"),
      gap: box.scrollHeight - box.clientHeight - box.scrollTop,
    }
  })
}

async function fixedPage(page: Page) {
  assert(await page.evaluate(() => scrollY === 0 && scrollX === 0 &&
    Array.from(document.querySelectorAll(".chat-layout, .chat-main")).every(node => node.scrollTop === 0 && node.scrollLeft === 0)))
}

async function dockFocus(page: Page, control: Locator) {
  await page.keyboard.press("Tab")
  const state = await control.evaluate(node => {
    const dock = node.closest(".chat-dock")?.getBoundingClientRect()
    if (!dock) throw new Error("Missing dock")
    const rect = node.getBoundingClientRect()
    const room = Math.min(rect.left - dock.left, dock.right - rect.right, rect.top - dock.top, dock.bottom - rect.bottom)
    const center = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    return { room, focused: node === document.activeElement && node.matches(":focus-visible"), hit: node.contains(center) }
  })
  assert(state.focused && state.hit && state.room >= 2, "Dock control must be reachable with space for its focus ring: " + control)
  await fixedPage(page)
}

async function recoveryControls(page: Page, jump: Locator, check: Checks["check"]) {
  const button = (name: string) => page.getByRole("button", { name, exact: true })
  const dock = page.locator(".chat-dock")
  await dockFocus(page, button("View recent activity"))
  await check(page, "jump-short-recovery")
  const alert = await dock.evaluate(node => {
    const box = node.getBoundingClientRect()
    const status = node.querySelector("#chat-recovery")?.getBoundingClientRect()
    return status && status.top >= box.top && status.bottom <= box.bottom && node.scrollWidth <= node.clientWidth
  })
  assert(alert, "The full recovery notice must be readable")
  const start = await dock.evaluate(node => node.scrollTop)
  await dockFocus(page, page.getByRole("textbox", { name: "Message" }))
  await page.keyboard.type("Draft")
  for (const name of ["Resume work", "Send as new", "Check receipt"]) await dockFocus(page, button(name))
  await check(page, "jump-short-actions")
  const keyboard = await dock.evaluate(node => node.scrollTop)
  assert(keyboard > start, "Tab must scroll the recovery actions into view without a wheel")
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+Tab")
  assert(await jump.evaluate(node => node === document.activeElement && node.matches(":focus-visible")))

  // Exercise wheel scrolling separately while Jump keeps keyboard focus.
  await dock.hover({ position: { x: 4, y: 4 } })
  const remaining = await dock.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)
  assert(remaining > 1)
  await page.mouse.wheel(0, remaining)
  await page.waitForFunction(() => {
    const node = document.querySelector(".chat-dock")
    return node && node.scrollTop > 0 && node.scrollHeight - node.clientHeight - node.scrollTop <= 1
  })
  await fixedPage(page)
  assert(await jump.evaluate(node => node === document.activeElement && node.matches(":focus-visible")))
}

async function wheelPastJump(page: Page, entry: Locator, log: Locator, jump: Locator) {
  await entry.focus()
  await log.hover()
  await page.keyboard.press("Shift+Tab")
  assert(await jump.evaluate(node => node === document.activeElement && node.matches(":focus-visible")))
  await page.mouse.wheel(0, await log.evaluate(box => box.scrollHeight))
  await jump.waitFor({ state: "hidden" })
  const end = await layout(log)
  assert(end.gap <= 2)
  assert(end.focused, "The log must retain keyboard focus when scrolling removes Jump")
  await page.keyboard.press("Home")
  assert(await log.evaluate(box => box === document.activeElement && box.scrollTop === 0))
}

async function jumpJourney(page: Page, short: boolean, { check, atBottom }: Checks) {
  const log = page.getByRole("log", { name: "Messages" })
  const jump = page.getByRole("button", { name: "Jump to latest" })
  const entry = short ? page.getByRole("button", { name: "View recent activity" }) : page.getByRole("textbox", { name: "Message" })
  const label = short ? "jump-short-" : "jump-"
  await log.getByText(/^Earlier result old2/).waitFor()
  await log.getByText(/^Loading (reply|message)…$/).first().waitFor({ state: "detached" })
  await page.getByRole("button", { name: "Load earlier messages" }).waitFor()
  if (short) await page.locator("#chat-recovery code").waitFor()
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  await entry.focus()
  await atBottom(page)
  const before = await layout(log)
  await check(page, label + "before")
  const anchor = await wheelToPartial(page, log, "old2")
  await jump.waitFor()
  assert(await entry.evaluate(node => node === document.activeElement))
  await page.keyboard.press("Shift+Tab")
  if (short) await recoveryControls(page, jump, check)
  const detached = await layout(log)
  const target = await jump.evaluate(node => {
    const { top, bottom, left, right, width, height } = node.getBoundingClientRect()
    const style = getComputedStyle(node)
    const stroke = parseFloat(style.outlineWidth)
    return { top, bottom, right, width, height, focused: node === document.activeElement && node.matches(":focus-visible"),
      inset: style.outlineStyle === "solid" && stroke > 0 && parseFloat(style.outlineOffset) <= -stroke,
      hit: node.contains(document.elementFromPoint(left + width / 2, top + height / 2)) }
  })
  await check(page, label + "detached")
  await fixedPage(page)
  const overlap = Math.max(0, detached.bottom - target.top)
  console.log("Jump layout", page.viewportSize(), JSON.stringify({ before, detached, target, overlap, anchor }))
  assert(target.focused, "Shift+Tab from the dock must reach Jump")
  await page.keyboard.press("Enter")
  await jump.waitFor({ state: "hidden" })
  await atBottom(page)
  const after = await layout(log)
  await check(page, label + "latest")
  await fixedPage(page)
  await page.keyboard.press("Home")
  const home = await log.evaluate(box => ({ top: box.scrollTop, focused: box === document.activeElement }))
  await page.keyboard.press("Tab")
  const copy = log.locator('[data-message-id="old2"]').getByRole("button", { name: "Copy reply" })
  const next = await copy.evaluate(node => node === document.activeElement)
  console.log("After Jump", page.viewportSize(), JSON.stringify({ after, home, next }))
  await wheelPastJump(page, entry, log, jump)
  return { before, detached, target, overlap, after, home, next, anchor }
}

// Use a fresh tab so the pending Chat receipt never replaces the main journey's submission.
async function measure(source: Page, conversation: string, short: boolean, checks: Checks) {
  const page = await source.context().newPage()
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  page.setDefaultTimeout(8000)
  try {
    if (short) {
      await page.setViewportSize({ width: 320, height: 568 })
      const bucket = await source.evaluate(() => Object.keys(sessionStorage).find(key => key.startsWith("aboiteau.work.submissions.")))
      assert(bucket)
      await page.addInitScript(({ bucket, conversation }) => {
        sessionStorage.setItem(bucket, JSON.stringify([{ conversation, kind: "pending", chat: true,
          key: crypto.randomUUID(), startedAt: Date.now(), fingerprint: "0".repeat(64) }]))
      }, { bucket, conversation })
    }
    const path = "/api/conversations/" + encodeURIComponent(conversation) + "/turns/old2/reply"
    await page.route(new URL(path, source.url()).href, route => {
      const request = route.request()
      const headers = request.headers()
      assert.equal(request.method(), "GET")
      assert(!headers.authorization)
      assert.equal(headers["x-aboiteau-session-id"], "browser-one")
      assert.equal(headers["x-aboiteau-agent-scope"], "scope-mine")
      return route.fulfill({ json: {
        available: true, replay: "retained", reply: "Earlier result old2." + " Check the order of events before retrying the request.".repeat(12),
      } })
    })
    await page.goto(source.url())
    const result = await jumpJourney(page, short, checks)
    assert.deepEqual(errors, [])
    return result
  } finally {
    await page.close()
  }
}

function verifyLayout({ before, detached, target, overlap, after, home, next, anchor }: Awaited<ReturnType<typeof measure>>) {
  assert.equal(overlap, 0, "Jump must sit below the log")
  assert(target.inset, "Jump needs a visible inset keyboard focus outline")
  assert(target.hit && target.width >= 44 && target.height >= 44)
  assert(target.bottom <= detached.dockTop && target.right <= detached.right)
  assert(Math.abs(target.right - detached.dockRight) <= 1, "Jump must align with the end of the dock")
  assert(detached.height > detached.line && detached.load > 0)
  assert.equal(detached.first, "old2")
  assert(detached.rowTop !== undefined)
  assert(Math.abs(detached.rowTop - anchor.top) <= 2 && Math.abs(detached.rowTop - detached.top + 24) <= 2)
  for (const full of [before, after]) {
    assert.equal(full.width, detached.width)
    assert.equal(full.top, detached.top)
    assert(Math.abs(full.dockTop - full.bottom) <= 1, "Jump must release its row when following")
    assert(full.gap <= 2)
  }
  assert(after.focused)
  assert.deepEqual(home, { top: 0, focused: true })
  assert(next, "Tab from the log must reach the earliest Copy reply after Jump")
}

export async function verifyJump(source: Page, conversation: string, check: Checks["check"], atBottom: Checks["atBottom"]) {
  const results = [await measure(source, conversation, false, { check, atBottom })]
  if (source.viewportSize()?.width === 320) results.push(await measure(source, conversation, true, { check, atBottom }))
  for (const result of results) verifyLayout(result)
}
