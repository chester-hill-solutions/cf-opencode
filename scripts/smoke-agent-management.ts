import { hookFixture, webhookJourney } from "./smoke-automation-webhook"
import assert from "node:assert/strict"
import { resolve } from "node:path"
import type { Page, Route } from "playwright"

const conversation = "tenant:mine:agent:default:work-automation"
const destination = "https://fixture.slack.invalid/archives/demo"
const ruleID = "6cfab3bd-9100-42ea-8cee-536c16030331"
const source = "/api/conversations/" + encodeURIComponent(conversation) + "/workspace/automation"
const legacy = conversation + "-legacy"
const occurrence = { localDate: "2027-02-01", dueAt: Date.UTC(2027, 1, 1, 9) }

function scheduleFixture() {
  const checks = { run: [] as string[], saves: 0, removals: 0, reads: 0 }
  let rule = { task: "Initial agent task", ruleID, revision: 1, cron: null as string | null, scheduleEnabled: true, localTime: "09:00", timeZone: "UTC", enabled: true, missedRunPolicy: "skip" }
  const hooks = hookFixture(source, ruleID, () => rule.revision)
  let exists = true
  let reject = true
  function status(full: boolean) {
    return {
      rule: exists ? rule : null, scope: { profileID: "persistent", bindingID: null }, runs: hooks.runs(),
      nextRun: exists && rule.enabled && rule.scheduleEnabled ? { ...occurrence, disposition: "scheduled" } : null,
      slackDelivery: exists, ...(exists && full && { slackDestination: { url: destination } }),
    }
  }
  function index(route: Route, personal: boolean) {
    const cursor = new URL(route.request().url()).searchParams.get("cursor")
    if (!cursor && personal) return route.fulfill({ json: { items: [], nextCursor: conversation, unavailable: [], legacyDiscoveryLimited: true } })
    const items = exists && personal ? [{ conversation, status: status(false) }] : []
    return route.fulfill({ json: { items, nextCursor: null, unavailable: personal && checks.reads++ === 1 ? ["unavailable"] : [], legacyDiscoveryLimited: true } })
  }
  function update(route: Route) {
    const method = route.request().method()
    if (method === "GET") return route.fulfill({ json: status(true) })
    const body = route.request().postDataJSON()
    assert.equal(body.expectedRuleID, exists ? ruleID : null)
    assert.equal(body.expectedRevision, exists ? rule.revision : null)
    if (method === "DELETE") {
      exists = false
      checks.removals++
      return route.fulfill({ json: { ok: true } })
    }
    assert.equal(method, "PUT")
    if (exists) assert.equal(body.expectedSlackDestinationURL, destination)
    if (reject && body.task === "Updated task") {
      reject = false
      return route.fulfill({ status: 409, json: { error: "Stale schedule" } })
    }
    checks.saves++
    const { task, enabled, localTime, timeZone, cron, scheduleEnabled } = body
    assert.equal(typeof scheduleEnabled, "boolean")
    assert.equal("repeat" in body, false)
    rule = { ...rule, task, enabled, localTime, timeZone, cron, scheduleEnabled, revision: rule.revision + 1 }
    exists = true
    return route.fulfill({ json: status(true) })
  }
  function run(route: Route) {
    const body = route.request().postDataJSON()
    assert.equal(body.expectedRuleID, ruleID)
    assert.equal(body.expectedRevision, rule.revision)
    checks.run.push(body.requestID)
    if (checks.run.length === 1) return route.fulfill({ status: 503, json: {} })
    return route.fulfill({ json: { run: { runID: "fixture", status: "queued", at: Date.now() } } })
  }
  return { checks, index, update, run, hooks }
}

export function managementFixture(active: () => { personal: boolean; name: string }) {
  const schedules = scheduleFixture()
  let suggestions = 0
  const profile = () => ({ name: active().name, canRename: active().personal, suggestionAvailable: true })
  const routes: Record<string, (route: Route) => Promise<void>> = {
    ...schedules.hooks.routes,
    "GET /api/agent/name": route => route.fulfill({ json: profile() }),
    "PUT /api/agent/name": route => {
      const { expectedName, name } = route.request().postDataJSON()
      assert.equal(expectedName, active().name)
      assert(active().personal)
      active().name = name
      return route.fulfill({ json: profile() })
    },
    "POST /api/agent/name/suggest": route => {
      assert.deepEqual(route.request().postDataJSON(), {})
      if (++suggestions === 1) return route.fulfill({ status: 503, json: {} })
      return route.fulfill({ json: { name: "Suggested " + suggestions } })
    },
    "GET /api/agent/automations": route => schedules.index(route, active().personal),
    ["GET " + source]: schedules.update,
    ["GET " + source.replace("work-automation", "work-automation-legacy")]: schedules.update,
    ["PUT " + source]: schedules.update,
    ["DELETE " + source]: schedules.update,
    ["POST " + source + "/preview"]: route => {
      assert.deepEqual(route.request().postDataJSON(), { localTime: "09:00", timeZone: "UTC", count: 3, cron: custom })
      const nextRuns = [0, 15, 30].map(minutes => ({ ...occurrence, dueAt: occurrence.dueAt + minutes * 60_000 }))
      return route.fulfill({ json: { nextRun: occurrence, nextRuns, description: "Every 15 minutes on weekdays, 09:00 to 17:45" } })
    },
    ["POST " + source + "/run"]: schedules.run,
  }
  return { routes, checks: schedules.checks }
}

type Checks = ReturnType<typeof managementFixture>["checks"]
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })

async function inspect(page: Page, label: string) {
  const section = page.locator("#agent")
  const shots = Bun.env.AGENT_SWITCH_SCREENSHOTS
  const width = page.viewportSize()?.width
  if (shots) await section.screenshot({ path: resolve(shots, label + "-" + width + ".png"), animations: "disabled" })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), label + " overflow at " + width)
}

async function naming(page: Page) {
  const draft = page.getByLabel("Agent name", { exact: true })
  const preview = page.getByLabel("Suggested name")
  await button(page, "Rename agent").press("Enter")
  await draft.fill("My manual draft")
  await button(page, "Suggest a name").click()
  await page.getByText(/Couldn’t suggest/).waitFor()
  await button(page, "Suggest a name").click()
  await preview.waitFor()
  assert.equal(await draft.inputValue(), "My manual draft")
  await button(page, "Cancel suggestion").click()
  assert.equal(await draft.inputValue(), "My manual draft")
  await button(page, "Suggest a name").click()
  await button(page, "Regenerate").click()
  await page.locator('#suggested-name[value="Suggested 4"]').waitFor()
  await preview.fill("Team assistant")
  await inspect(page, "suggestion")
  await button(page, "Use suggestion").press("Enter")
  await button(page, "Save name").click()
  await page.getByText("Agent name saved.").waitFor()
  assert.equal(await page.locator("#agent h3").first().innerText(), "Team assistant")
  assert.match(await page.getByLabel("Choose agent").innerText(), /Team assistant · mine\/default/)
  await page.goto(new URL("/workspace/", page.url()).href)
  await page.locator(".agent-current strong").getByText("Team assistant").waitFor()
  await page.locator(".agent-manage-link").press("Enter")
  await button(page, "Rename agent").click()
  await draft.fill("Personal assistant")
  await button(page, "Save name").click()
  await page.getByText("Agent name saved.").waitFor()
}

const custom = "*/15 9-17 * * MON-FRI"
async function changeTiming(page: Page) {
  const repeat = page.getByLabel("Repeat", { exact: true })
  await repeat.selectOption("weekdays")
  await repeat.selectOption("weekly")
  assert(await page.getByLabel("Monday", { exact: true }).isChecked())
  await page.getByLabel("Wednesday", { exact: true }).press("Space")
  await repeat.selectOption("cron")
  const pattern = page.getByLabel("Cron expression")
  assert.equal(await pattern.inputValue(), "0 9 * * 1,3")
  await pattern.fill("90 50 * * *")
  assert(await button(page, "Preview next runs").isDisabled())
  assert(await button(page, "Save schedule").isDisabled())
  await pattern.fill(custom)
}

async function restoreTiming(page: Page) {
  await page.reload()
  await button(page, "Manage automations").click()
  await button(page, "Edit schedule").click()
  assert.equal(await page.getByLabel("Cron expression").inputValue(), custom)
  await page.getByLabel("Run on a schedule").press("Space")
  await button(page, "Save schedule").click()
  await page.getByText("Automation saved. Schedule off.").waitFor()
  await button(page, "Edit schedule").click()
  const schedule = page.getByLabel("Run on a schedule")
  assert.equal(await schedule.isChecked(), false)
  await schedule.press("Space")
  await page.getByLabel("Repeat", { exact: true }).selectOption("daily")
  await button(page, "Save schedule").click()
  await page.getByText("Schedule saved and enabled.").waitFor()
}

async function edit(page: Page) {
  await button(page, "Manage automations").click()
  await page.getByText(/Some conversations couldn’t/).waitFor()
  await button(page, "Refresh automations").click()
  await page.getByText(/Some conversations couldn’t/).waitFor({ state: "hidden" })
  await button(page, "Pause").click()
  await button(page, "Resume").click()
  await page.getByText("Automation resumed.").waitFor()
  await button(page, "Edit schedule").click()
  const task = page.getByLabel("Task (required)")
  await task.fill("Updated task")
  assert(await page.getByLabel("Choose agent").isDisabled())
  await changeTiming(page)
  await button(page, "Preview next runs").click()
  await page.getByText(/Preview ·/).waitFor()
  assert.equal(await page.locator(".automation-preview time").count(), 3)
  await inspect(page, "schedule-editor")
  await button(page, "Save schedule").click()
  await page.getByText(/schedule or its destination changed/).waitFor()
  assert.equal(await task.inputValue(), "Updated task")
  await button(page, "Save schedule").click()
  await page.getByText("Schedule saved and enabled.").waitFor()
}

export async function management(page: Page, checks: Checks, grantOwner: () => void) {
  await naming(page)
  await edit(page)
  grantOwner()
  await restoreTiming(page)
  await webhookJourney(page, inspect)
  assert.equal(checks.run.length, 0)
  await button(page, "Run now").click()
  await page.getByText(/Couldn’t confirm the run/).waitFor()
  await button(page, "Run now").click()
  await page.getByText(/Run accepted/).waitFor()
  assert.equal(checks.run.length, 2)
  assert.equal(checks.run[0], checks.run[1])
  await button(page, "Remove").click()
  await button(page, "Keep automation").press("Enter")
  assert.equal(checks.removals, 0)
  await button(page, "Remove").click()
  await button(page, "Confirm removal").click()
  await page.getByText(/No automations found/).waitFor()
  await button(page, "Create or find automation").click()
  await page.locator("#schedule-key").fill(conversation.replace("mine", "group"))
  await button(page, "Check conversation").click()
  await page.getByText(/Use a persistent conversation key/).waitFor()
  await page.locator("#schedule-key").fill(conversation)
  await button(page, "Check conversation").click()
  await page.getByLabel("Task (required)").fill("New daily task")
  await button(page, "Save and enable").click()
  await page.getByText("New daily task").waitFor()
  assert.equal(checks.saves, 6)
  assert.equal(checks.removals, 1)
  assert.equal(checks.run.length, 2)
  await inspect(page, "schedule-list")
  await button(page, "Create or find automation").click()
  await page.locator("#schedule-key").fill(legacy)
  await button(page, "Check conversation").click()
  await page.getByText(/Found an existing schedule/).waitFor()
  await page.getByText(legacy, { exact: true }).waitFor()
  assert.equal(checks.saves, 6)
  await page.reload()
  await button(page, "Manage automations").click()
  await page.getByText("New daily task").waitFor()
}
