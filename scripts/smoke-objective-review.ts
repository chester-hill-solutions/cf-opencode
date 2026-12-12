/** Pipe in one locally generated pilot receipt. No endpoint, live navigation or grant required. */
import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { chromium, type Page } from "playwright"
import type { PilotReceipt } from "../integrations/harness/objective-pilot-types"
import { renderObjectiveReview } from "./objective-review"

const screenshots = Bun.env.OBJECTIVE_REVIEW_SCREENSHOTS
const receipt: PilotReceipt = await Bun.stdin.json()
assert.equal(receipt.kind, "local-objective-pilot")
assert.equal(receipt.integration.accepted, true)
assert.equal(receipt.workers.length, 2)
assert(receipt.history.length >= 1)
if (screenshots) await mkdir(screenshots, { recursive: true })

async function capture(page: Page, name: string) {
  const width = page.viewportSize()?.width
  await page.evaluate(() => document.fonts.ready)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + " overflow at " + width)
  if (screenshots) await page.screenshot({ path: resolve(screenshots, "objective-" + name + "-" + width + ".png"), fullPage: true })
}

async function check(page: Page) {
  await page.setContent(renderObjectiveReview(receipt))
  await page.getByRole("heading", { name: receipt.goal }).waitFor()
  await page.getByRole("heading", { name: "Local checks passed" }).waitFor()
  assert.equal(await page.locator("script,a:not([href^=\"#\"]),button,img,form,iframe").count(), 0)
  const current = page.locator(".integration")
  for (const id of [receipt.integration.commit, receipt.integration.tree]) assert((await current.innerText()).includes(id))
  await capture(page, "current")
  await page.getByRole("link", { name: "Combined revision" }).press("Enter")
  await page.waitForURL("**#combined")
  for (const worker of receipt.workers) {
    const title = worker.slot === "contract" ? "Contract receipt" : "Consumer receipt"
    await page.getByText(title, { exact: true }).press("Enter")
    await page.getByText(worker.commit, { exact: true }).first().waitFor()
    assert(!(await page.content()).includes(worker.workURL))
  }
  await page.getByText("Check evidence", { exact: true }).press("Enter")
  assert((await current.innerText()).includes(receipt.integration.checkerSHA256))
  await page.getByText("Historical evidence", { exact: true }).first().press("Enter")
  await page.getByText("integration → consumer → contract", { exact: true }).first().waitFor()
  await page.getByText("Handoff evidence", { exact: true }).press("Enter")
  await page.getByText(receipt.coordination.planSHA256, { exact: true }).waitFor()
  await capture(page, "expanded")
  const previous = receipt.history.find(check => !check.accepted && check.commit === receipt.integration.commit &&
    check.tree === receipt.integration.tree)
  assert(previous)
  await page.getByText(/Same commit and tree as the current check/).first().waitFor()
  if (previous.consumerInputSHA256 && previous.consumerInputSHA256 !== previous.contractSHA256) {
    await page.getByText("Stale consumer input").first().waitFor()
    assert((await page.content()).includes(previous.consumerInputSHA256))
  }
  await page.setContent(renderObjectiveReview({ ...receipt, integration: previous, history: [] }))
  await page.getByRole("heading", { name: "Integration blocked" }).waitFor()
  for (const finding of previous.findings) assert((await page.locator(".verdict").innerText()).includes(finding))
  await capture(page, "blocked")
}

const executablePath = Bun.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
const browser = await chromium.launch(executablePath ? { executablePath } : {})
try {
  for (const width of [1280, 375, 320]) {
    const requests: string[] = []
    const page = await browser.newPage({ viewport: { width, height: 860 }, javaScriptEnabled: false, serviceWorkers: "block" })
    page.setDefaultTimeout(6000)
    await page.route("**/*", route => {
      requests.push(route.request().resourceType())
      return route.abort()
    })
    await check(page)
    assert.deepEqual(requests, [])
    await page.close()
    console.log("Local objective review passed at " + width + "px")
  }
} finally {
  await browser.close()
}
