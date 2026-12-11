import assert from "node:assert/strict"
import { resolve } from "node:path"
import { chromium, type Browser, type BrowserContext, type Page, type Route } from "playwright"
import { WORK_RUN_TRANSFER_PATH, type WorkRunTransferOffer, type WorkRunTransferResult } from "../src/work-run-transfer"

// Built Work UI against a disposable, fully intercepted browser fixture.
const origin = "https://work-run-claim.invalid"
const publicDirectory = resolve(import.meta.dir, "../public")
const id = "da1bb035-a03e-458c-a448-06d46e030f82"
const opener = `${origin}/workspace/#claim=${id}`
const csrf = "synthetic-claim-csrf"
const reply = "Retained Work result\n\n" + "LongResultIdentifier".repeat(7)
const result: WorkRunTransferResult = {
  id, reply, claimedAt: Date.UTC(2026, 11, 11, 19, 20),
  source: {
    turnID: "turn_96a1bb03-a03e-458c-a448-06d46e030f82", finishedAt: Date.UTC(2026, 11, 11, 18, 45),
    replySHA256: new Bun.CryptoHasher("sha256").update(reply).digest("hex"),
  },
}
const offer: WorkRunTransferOffer = { ...result, claimedAt: null, expiresAt: Date.UTC(2026, 11, 18, 19, 20) }
const offerPath = `${WORK_RUN_TRANSFER_PATH}/offers/${id}`
const claimPath = `${offerPath}/claim`
const ownedPath = `${WORK_RUN_TRANSFER_PATH}/results/${id}`
const authStatic = new Map<string, unknown>([
  ["/api/auth/config", { slack: false, signup: true }],
  ["/api/usage", { date: "2026-12-11", costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 1 }],
  ["/api/conversations", { conversations: [] }],
])

type Viewer = "signed-out" | "owner" | "wrong" | "unverified"

async function interceptWork(context: BrowserContext, initial: Viewer = "signed-out") {
  const calls: string[] = []
  let viewer = initial, claimed = false
  let claimResponse: { status: number; hold?: Promise<void> } = { status: 200 }
  const unavailable = (route: Route) => route.fulfill({ status: 404, json: { error: "work_transfer_unavailable" } })

  function auth(route: Route, path: string) {
    if (path === "/api/session") {
      return viewer === "signed-out" ? route.fulfill({ status: 401, json: {} }) : route.fulfill({
        json: { user: { id: viewer, email: "fixture-claim@example.invalid" }, session: { id: `session-${viewer}` }, csrfToken: csrf, binding: null },
      })
    }
    if (path === "/api/auth/sign-up/email") {
      const request = route.request()
      assert(!request.postData()?.includes(id) && !request.headers().referer?.includes(id))
      return route.fulfill({ json: { pending: true } })
    }
    if (path === "/api/auth/verify-email") {
      assert(!route.request().url().includes(id))
      viewer = "owner"
      return route.fulfill({ json: {} })
    }
    return undefined
  }

  async function transfer(route: Route, path: string) {
    const request = route.request()
    calls.push(`${request.method()} ${path}`)
    assert.equal(request.headers().authorization, undefined)
    if (viewer !== "owner") return unavailable(route)
    if (path === offerPath) return route.fulfill({ json: { offer: claimed ? { ...offer, claimedAt: result.claimedAt } : offer } })
    if (path === ownedPath) return claimed ? route.fulfill({ json: { result } }) : unavailable(route)
    if (path === `${WORK_RUN_TRANSFER_PATH}/results`) return route.fulfill({
      json: { results: claimed ? [{ id, finishedAt: result.source.finishedAt, claimedAt: result.claimedAt }] : [] },
    })
    if (path !== claimPath) return unavailable(route)
    assert.equal(request.method(), "POST")
    assert.equal(request.postData(), null)
    assert.equal(request.headers()["x-csrf-token"], csrf)
    const { status, hold } = claimResponse
    await hold
    if (status !== 200) return route.fulfill({ status, json: { error: "work_transfer_unavailable" } })
    claimed = true
    return route.fulfill({ json: { result } })
  }

  await context.route("**/*", route => {
    const url = new URL(route.request().url()), path = url.pathname
    if (url.origin !== origin) return route.abort()
    if (path.startsWith(WORK_RUN_TRANSFER_PATH + "/")) return transfer(route, path)
    if (!path.startsWith("/api/")) {
      const file = path.endsWith("/") ? path + "index.html" : path
      return route.fulfill({ path: resolve(publicDirectory, "." + file) })
    }
    return auth(route, path) ?? route.fulfill({ json: authStatic.get(path) ?? {} })
  })
  return { calls, nextClaim: (status: number, hold?: Promise<void>) => { claimResponse = { status, hold } } }
}

const claimButton = (page: Page) => page.getByRole("button", { name: "Claim Work result", exact: true })
const workReply = (page: Page) => page.locator("pre[aria-label='Work reply']")

async function verifySignUpLayout(page: Page, width: number) {
  const submit = page.getByRole("button", { name: "Create account", exact: true })
  const form = page.locator("form").filter({ has: submit })
  await form.waitFor()
  const columns = await form.evaluate(element => {
    const frame = element.getBoundingClientRect()
    const controls = [...element.querySelectorAll("input, button[type=submit]")].map(control => control.getBoundingClientRect())
    return {
      count: controls.length,
      stacked: controls.every((control, index) => index === 0 || control.top >= (controls[index - 1]?.bottom ?? Infinity)),
      fits: controls.every(control => control.width >= 220 && control.height >= 44 &&
        Math.abs(control.left - frame.left) < 2 && Math.abs(control.right - frame.right) < 2),
      noOverflow: document.documentElement.scrollWidth <= window.innerWidth,
    }
  })
  assert.deepEqual(columns, { count: 5, stacked: true, fits: true, noOverflow: true })
  assert(await form.getByText("At least 12 characters.", { exact: true }).isVisible())
  assert(await page.getByRole("button", { name: "Sign in instead", exact: true }).isVisible())
  if (Bun.env.WORK_CLAIM_SCREENSHOTS) {
    await page.screenshot({ animations: "disabled", fullPage: true, path: resolve(Bun.env.WORK_CLAIM_SCREENSHOTS, `work-result-sign-up-${width}.png`) })
  }
  const [first, ...following] = await form.locator("input, button[type=submit]").all()
  assert(first)
  await first.focus()
  for (const control of following) {
    await page.keyboard.press("Tab")
    assert(await control.evaluate(element => document.activeElement === element))
  }
}

async function signUpAndReturn(page: Page, fixture: Awaited<ReturnType<typeof interceptWork>>, width: number) {
  await page.goto(opener)
  await page.getByText(/reopen your original Work result link/).waitFor()
  await verifySignUpLayout(page, width)
  await page.getByLabel("Email", { exact: true }).fill("fixture-claim@example.invalid")
  await page.getByLabel("Password", { exact: true }).fill("synthetic-password-only")
  await page.getByLabel("Confirm password", { exact: true }).fill("synthetic-password-only")
  await page.getByRole("button", { name: "Create account", exact: true }).click()
  const confirmation = page.getByRole("heading", { name: "Check your inbox", exact: true })
  await confirmation.waitFor()
  await page.getByText(/check your email to verify/i).waitFor()
  assert.equal(await page.locator("form.token-form, .token-section input").count(), 0)
  assert.equal(await page.getByRole("button", { name: "Create account", exact: true }).count(), 0)
  assert(await confirmation.evaluate(element => document.activeElement === element))
  const signIn = page.getByRole("button", { name: "Sign in", exact: true })
  await page.keyboard.press("Tab")
  assert(await signIn.evaluate(element => document.activeElement === element))
  if (Bun.env.WORK_CLAIM_SCREENSHOTS) {
    await page.screenshot({ animations: "disabled", fullPage: true, path: resolve(Bun.env.WORK_CLAIM_SCREENSHOTS, `work-result-check-inbox-${width}.png`) })
  }
  if (width === 913) {
    await page.keyboard.press("Enter")
    const signInHeading = page.getByRole("heading", { name: "Sign in", exact: true })
    await signInHeading.waitFor()
    assert(await signInHeading.evaluate(element => document.activeElement === element))
    assert.equal(await page.getByLabel("Email", { exact: true }).inputValue(), "fixture-claim@example.invalid")
    assert.equal(await page.getByLabel("Password", { exact: true }).inputValue(), "")
  }
  assert.equal(page.url(), opener)
  assert.deepEqual(fixture.calls, [])
  assert(await workReply(page).isHidden())

  const verification = await page.context().newPage()
  await verification.goto(`${origin}/verify-email/?token=synthetic-verify-token`)
  await verification.getByRole("link", { name: "Continue to Aboiteau", exact: true }).waitFor()
  await verification.close()
  await page.bringToFront()
  await page.evaluate(() => window.dispatchEvent(new Event("focus")))
  await claimButton(page).waitFor()
  assert.deepEqual(fixture.calls, [`GET ${offerPath}`])
  assert.equal(await workReply(page).textContent(), reply)
}

async function claimAndReopen(page: Page, fixture: Awaited<ReturnType<typeof interceptWork>>, width: number) {
  const target = claimButton(page)
  fixture.nextClaim(503)
  await target.focus()
  await target.press("Enter")
  await page.getByRole("status").filter({ hasText: "Couldn’t confirm the claim. Try again." }).waitFor()
  assert(await target.evaluate(element => document.activeElement === element))
  assert.equal(await workReply(page).textContent(), reply)

  const hold = Promise.withResolvers<void>()
  fixture.nextClaim(200, hold.promise)
  await target.press("Enter")
  const pending = page.getByRole("button", { name: "Claiming Work result…", exact: true })
  await pending.waitFor()
  assert.equal(await pending.getAttribute("aria-disabled"), "true")
  assert(await pending.evaluate(element => document.activeElement === element && element.matches(":focus-visible")))
  await pending.press("Space")
  hold.resolve()
  await page.getByRole("status").filter({ hasText: "Work result claimed and saved in your account." }).waitFor()
  const openWork = page.getByRole("link", { name: "Open Work", exact: true })
  assert(await openWork.evaluate(element => document.activeElement === element && element.matches(":focus-visible")))
  assert(await target.isHidden())
  assert.equal(page.url(), `${origin}/workspace/#result=${id}`)
  assert.equal(fixture.calls.filter(path => path === `POST ${claimPath}`).length, 2)
  const sourceRecord = page.getByText("Source record", { exact: true })
  const originalTurn = page.getByText(result.source.turnID, { exact: true })
  assert(await originalTurn.isHidden())
  await sourceRecord.focus()
  await sourceRecord.press("Enter")
  assert(await originalTurn.isVisible())
  assert(await page.getByText(result.source.replySHA256, { exact: true }).isVisible())
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  assert(await page.evaluate((offerID) => !JSON.stringify([localStorage, sessionStorage]).includes(offerID), id))
  if (Bun.env.WORK_CLAIM_SCREENSHOTS) {
    await page.screenshot({ animations: "disabled", path: resolve(Bun.env.WORK_CLAIM_SCREENSHOTS, `work-result-claim-${width}.png`) })
  }

  await page.reload()
  await workReply(page).waitFor()
  assert.equal(await workReply(page).textContent(), reply)
  assert(fixture.calls.includes(`GET ${ownedPath}`))
  await openWork.click()
  const account = page.getByRole("region", { name: "Claimed Work results", exact: true })
  await account.waitFor()
  assert(await workReply(page).isHidden())
  if (Bun.env.WORK_CLAIM_SCREENSHOTS) {
    await account.screenshot({ animations: "disabled", path: resolve(Bun.env.WORK_CLAIM_SCREENSHOTS, `claimed-work-results-${width}.png`) })
  }
  await account.getByRole("link", { name: /^Open result from / }).click()
  await workReply(page).waitFor()
  assert.equal(await workReply(page).textContent(), reply)
  assert.equal(fixture.calls.filter(path => path === `POST ${claimPath}`).length, 2)
}

async function verifyClaim(browser: Browser, width: number, height = 800) {
  const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: "block" })
  try {
    const fixture = await interceptWork(context)
    const page = await context.newPage()
    page.setDefaultTimeout(6000)
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    await signUpAndReturn(page, fixture, width)
    await claimAndReopen(page, fixture, width)
    assert.deepEqual(errors, [])
    console.log(`PASS Work result claim at ${width}px`)
  } finally { await context.close() }
}

async function verifyUnavailable(browser: Browser) {
  for (const viewer of ["wrong", "unverified"] as const) {
    const context = await browser.newContext({ serviceWorkers: "block" })
    try {
      const fixture = await interceptWork(context, viewer)
      const page = await context.newPage()
      page.setDefaultTimeout(6000)
      await page.goto(opener)
      await page.getByText(/^This Work result is unavailable\./).waitFor()
      assert(await claimButton(page).isHidden() && await workReply(page).isHidden())
      await page.goto(`${origin}/workspace/#result=${id}`)
      await page.getByText(/^This Work result is unavailable\./).waitFor()
      assert(await workReply(page).isHidden())
      assert(fixture.calls.every(call => call.startsWith("GET ")))
    } finally { await context.close() }
  }
}

async function verifyExpiryAfterPreview(browser: Browser) {
  const context = await browser.newContext({ serviceWorkers: "block" })
  try {
    const fixture = await interceptWork(context, "owner")
    const page = await context.newPage()
    page.setDefaultTimeout(6000)
    await page.goto(opener)
    await claimButton(page).waitFor()
    assert(await workReply(page).isVisible())
    fixture.nextClaim(404)
    await claimButton(page).focus()
    await claimButton(page).press("Enter")
    await page.getByText(/^This Work result is unavailable\./).waitFor()
    assert(await workReply(page).isHidden())
    const refused = page.getByRole("button", { name: "Claim unavailable", exact: true })
    assert(await refused.evaluate(element => document.activeElement === element))
  } finally { await context.close() }
}

const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) })
try {
  await verifyClaim(browser, 390)
  await verifyClaim(browser, 913, 1161)
  await verifyClaim(browser, 1240)
  await verifyUnavailable(browser)
  await verifyExpiryAfterPreview(browser)
} finally { await browser.close() }
