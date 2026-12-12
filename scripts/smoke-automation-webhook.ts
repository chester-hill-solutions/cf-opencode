import assert from "node:assert/strict"
import type { Page, Route } from "playwright"
import type { AutomationWebhook } from "../src/workspace-automation"

const branch = "/api/automations/webhooks/"
const testSecret = "synthetic-local-secret"
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })

export function hookFixture(source: string, ruleID: string, revision: () => number) {
  let hook: AutomationWebhook | null = null
  let counter = 0
  let conflict = true
  const receipt = {
    trigger: "webhook", status: "queued", turnID: "test-turn", turnHistoryPath: "retained",
    executionState: "failed", runID: "test-run", webhookDuplicates: 1, at: Date.UTC(2027, 1, 1, 10),
  }
  function apply(route: Route, action: string, input: Pick<AutomationWebhook, "event" | "enabled" | "fields">) {
    const version = String(++counter)
    const path = branch + version
    if (action === "create") hook = { version, path, ...input }
    else if (action === "rotate" && hook) hook = { ...hook, version, path }
    else if (action === "update" && hook) hook = { ...hook, version, ...input }
    else if (action === "revoke") hook = null
    else throw new Error("Unexpected webhook action.")
    const secret = action === "create" || action === "rotate" ? testSecret + version : undefined
    return route.fulfill({ json: { webhook: hook, secret } })
  }
  const routes: Record<string, (route: Route) => Promise<void>> = {
    ["GET " + source + "/webhook"]: route => route.fulfill({ json: { webhook: hook } }),
    ["POST " + source + "/webhook"]: route => {
      const body = route.request().postDataJSON()
      assert.equal(body.expectedRuleID, ruleID)
      assert.equal(body.expectedRevision, revision())
      assert.equal(body.expectedWebhookVersion, hook?.version ?? null)
      const { event, enabled, fields, action, sample } = body
      if (action === "test") {
        assert(hook)
        const matched = sample.event === hook.event
        const preview = { matched, data: matched ? { version: "example" } : {} }
        return route.fulfill({ json: { webhook: hook, preview } })
      }
      if (action === "update" && conflict) {
        conflict = false
        return route.fulfill({ status: 409, json: {} })
      }
      return apply(route, action, { enabled, event, fields })
    },
  }
  return { routes, runs: () => hook ? [receipt] : [] }
}

async function create(page: Page) {
  await button(page, "Webhook").press("Enter")
  const event = page.getByLabel("Exact event name")
  await event.fill("release.published")
  assert(await page.getByLabel("Choose agent").isDisabled())
  const fields = page.getByLabel("Fields to send")
  await fields.fill("password")
  assert(await button(page, "Create webhook").isDisabled())
  await fields.fill("version")
  await page.getByLabel("Accept webhook deliveries").press("Space")
  await button(page, "Create webhook").click()
  await button(page, "Reveal secret").waitFor()
  assert.equal(await page.locator("#hook-secret").getAttribute("type"), "password")
  await button(page, "Reveal secret").click()
  assert.equal(await page.locator("#hook-secret").inputValue(), testSecret + "1")
  await button(page, "Clear secret").press("Enter")
  assert.equal(await page.locator("#hook-secret").count(), 0)
  assert(!await page.evaluate(key => [localStorage, sessionStorage, location.href].some(value => JSON.stringify(value).includes(key)), testSecret))
  await button(page, "Close webhook").click()
}

async function testFilter(page: Page) {
  await button(page, "Webhook").click()
  await page.getByText(/Duplicates ignored/).waitFor()
  assert.match(await page.getByText("Open turn in Work").getAttribute("href") ?? "", /turn=test-turn$/)
  await button(page, "Test without running").click()
  await page.getByText(/Event matched/).waitFor()
  await page.getByLabel("Sample event").fill("ignored")
  await button(page, "Test without running").click()
  await page.getByText(/Event did not match/).waitFor()
}

async function rotate(page: Page) {
  const event = page.getByLabel("Exact event name")
  await event.fill("release.created")
  await button(page, "Save webhook").click()
  await page.getByText(/automation or webhook changed/).waitFor()
  assert.equal(await event.inputValue(), "release.created")
  await button(page, "Save webhook").click()
  await page.getByText("Webhook saved.").waitFor()
  await button(page, "Rotate URL and secret").click()
  await button(page, "Confirm rotation").click()
  await button(page, "Clear secret").click()
  assert((await page.locator("#hook-endpoint").inputValue()).endsWith(branch + "3"))
  await button(page, "Revoke webhook").click()
  await button(page, "Cancel").click()
  await button(page, "Revoke webhook").click()
  await button(page, "Confirm revocation").click()
  await page.getByText(/Webhook revoked/).waitFor()
  assert.equal(await page.locator("#hook-endpoint").count(), 0)
  await button(page, "Close webhook").click()
}

export async function webhookJourney(page: Page, inspect: (page: Page, label: string) => Promise<void>) {
  await create(page)
  await testFilter(page)
  await inspect(page, "webhook")
  await rotate(page)
}
