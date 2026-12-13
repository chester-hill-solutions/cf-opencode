/** Read the same pilot output as the offline review smoke. All browser requests are intercepted. */
import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { chromium, type Page, type Route } from "playwright"
import type { LocalReceipt } from "../web/objective/receipt"

const origin = "https://objective-ui.invalid"
const shots = Bun.env.OBJECTIVE_REVIEW_SCREENSHOTS
const receipt: LocalReceipt = await Bun.stdin.json()
const execution = receipt.kind === "local-objective-execution"
const agent = { tenantID: "local", agentID: "default", name: "Cove", personal: true, slack: false }
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })

async function local(route: Route) {
  const request = route.request()
  const url = new URL(request.url())
  assert.equal(url.origin, origin)
  assert.equal(request.method(), "GET")
  assert(!url.search)
  if (!url.pathname.startsWith("/api/")) {
    const file = url.pathname.endsWith("/") ? url.pathname + "index.html" : url.pathname
    return route.fulfill({ path: resolve(import.meta.dir, "../public", "." + file) })
  }
  switch (url.pathname) {
    case "/api/session":
      return route.fulfill({ json: { agentScope: "local", agents: [agent], binding: agent, csrfToken: "csrf",
        session: { id: "browser" }, user: { id: "sample", email: "review@example.invalid" } } })
    case "/api/usage":
      return route.fulfill({ json: { date: "2026-12-12", costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 10 } })
    case "/api/conversations":
      return route.fulfill({ json: { conversations: [] } })
    case "/api/work-run-transfers/results":
      return route.fulfill({ json: { results: [] } })
    default: throw new Error("Unexpected request")
  }
}

async function capture(page: Page, stage: string) {
  await page.waitForFunction(() => !document.querySelector("[data-entering]"))
  const width = page.viewportSize()?.width
  if (shots) await page.screenshot({ path: resolve(shots, "work-objective-" + stage + "-" + width + ".png"), animations: "disabled" })
  assert(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll(".objective-body, .objective-panel")]
    .every(node => node.scrollWidth <= node.clientWidth + 1)), "Overflow at " + width + "px in " + stage)
}

async function open(page: Page, value: unknown) {
  const selector = page.waitForEvent("filechooser")
  await page.getByRole("button", { name: /Open (another|JSON receipt)/ }).click()
  await (await selector).setFiles({ name: "local-only.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(value)) })
}

async function replay(page: Page) {
  if (receipt.kind !== "local-objective-execution" || !receipt.execution.recoveredSessions) return
  for (const proof of receipt.execution.recoveredSessions) {
    const name = proof.slot === "contract" ? "Contract receipt" : "Consumer receipt"
    await page.getByText(name, { exact: true }).press("Enter")
    const history = page.getByText(proof.historySHA256, { exact: true })
    await history.scrollIntoViewIfNeeded()
    await capture(page, proof.slot)
    await page.getByText(name, { exact: true }).press("Enter")
  }
}

async function work(page: Page) {
  await page.goto(origin + "/workspace/")
  await button(page, "Saved goal").waitFor()
  const trigger = button(page, "Review local receipt")
  await trigger.press("Enter")
  await page.getByRole("dialog", { name: "Review local receipt" }).waitFor()
  await page.getByText("Local file · Read only · Nothing uploaded", { exact: true }).waitFor()
  await page.getByText(/For a plan saved to your account/).waitFor()
  await capture(page, "open")
  await page.getByText("How to create a receipt").press("Enter")
  await page.getByText("bun --no-env-file scripts/objective-pilot.ts").waitFor()
  await open(page, receipt)
  await page.getByText("Local checks passed").waitFor()
  await capture(page, "review")
  if (execution) {
    await replay(page)
    await page.getByText(/local calls · 0 external calls/).waitFor()
    await page.getByText("Session and checker").press("Enter")
    await page.getByText("edit_contract", { exact: true }).last().waitFor()
    await capture(page, "session")
  }
  await page.getByText("Recovery evidence").press("Enter")
  await page.getByText(receipt.recovered.turnID, { exact: true }).last().waitFor()
  await capture(page, "recovery")
  await page.getByText("Check " + receipt.history.length + " · Stale dependency").press("Enter")
  await page.getByText("Dependency · integration → consumer → contract").first().waitFor()
  await page.getByText("Same commit and tree as the latest check.").waitFor()
  await capture(page, "history")
  assert(!(await page.content()).includes("https://objective.invalid/"))
  const previous = receipt.history.at(-1)
  assert(previous)
  await open(page, { ...receipt, integration: previous, history: receipt.history.slice(0, -1) })
  await page.getByText("Review blocked").waitFor()
  await capture(page, "blocked")
  await open(page, { id: receipt.runID, goal: receipt.goal, baseCommit: receipt.baseCommit, spendCeilingUSD: 0,
    state: "running", attention: "Do not display arbitrary instructions", profile: execution ? "execution" : "pilot", planSHA256: receipt.coordination.planSHA256 })
  await page.getByText(/snapshot · running/).waitFor()
  assert(!await page.locator("body").innerText().then(text => text.includes("Do not display arbitrary instructions")))
  await capture(page, "in-progress")
  await open(page, { ...receipt, private: "never-display-or-upload" })
  await page.getByText(/Couldn’t open this receipt/).waitFor()
  assert(!await page.locator("body").innerText().then(text => text.includes("never-display-or-upload")))
  await capture(page, "invalid")
  await page.keyboard.press("Escape")
  await page.getByRole("dialog").waitFor({ state: "hidden" })
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "Review local receipt")
  await button(page, "New conversation").waitFor()
}

async function chat(page: Page) {
  await page.goto(origin + "/chat/")
  const prompt = page.getByRole("textbox", { name: "Message" })
  await prompt.fill("Unsent message")
  if (await button(page, "Open history").isVisible()) await button(page, "Open history").click()
  await button(page, "Review local receipt").click()
  await open(page, receipt)
  await page.getByText("Local checks passed").waitFor()
  await page.keyboard.press("Escape")
  await button(page, "Review local receipt").click()
  await button(page, "Open JSON receipt").waitFor()
  assert(!await page.locator("body").innerText().then(text => text.includes(receipt.goal)))
  assert(!await page.evaluate(goal => JSON.stringify([sessionStorage, localStorage]).includes(goal), receipt.goal))
  await page.keyboard.press("Escape")
  const close = page.locator('[data-slot="sheet-close"]')
  if (await close.isVisible()) await close.click()
  assert.equal(await prompt.inputValue(), "Unsent message")
}

if (shots) await mkdir(shots, { recursive: true })
const executablePath = Bun.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
const browser = await chromium.launch(executablePath ? { executablePath } : {})
try {
  for (const width of [1280, 375, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 790 }, hasTouch: width < 800, serviceWorkers: "block" })
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    page.setDefaultTimeout(6000)
    await page.route("**/*", local)
    await work(page)
    await chat(page)
    await page.close()
    assert.deepEqual(errors, [])
    console.log("Local review passed at " + width + "px")
  }
} finally {
  await browser.close()
}
