import assert from "node:assert/strict"
import { resolve } from "node:path"
import { chromium, type Browser, type Page, type Route } from "playwright"
import { conversationKey } from "../src/tenancy"
import type { DailyScheduleRule } from "../src/automation-schedule"
import type { AutomationRun } from "../src/workspace-automation"

const origin = "https://workspace.invalid"
const directory = resolve(import.meta.dir, "../public")
const csrf = "synthetic-automation-recovery-csrf"
const user = { id: "fixture-reviewer", email: "reviewer@example.invalid" }
const agent = { tenantID: "fixture", agentID: "primary", name: "Primary", role: "owner", personal: true, slack: false }
const conversation = conversationKey(agent, "work-automation-recovery")
const scope = { profileID: "fixture-profile", bindingID: null }
const rule: DailyScheduleRule = {
  schemaVersion: 1, ruleID: "77777777-7777-4777-8777-777777777777", revision: 7,
  effectiveAt: 1, task: "Private synthetic automation task", localTime: "09:00",
  timeZone: "America/Toronto", missedRunPolicy: "skip", enabled: true,
}
const emptyWork = { phase: "idle", activeTurnID: null, queueDepth: 0, settlementBlocked: false,
  checkpointAt: null, sessionID: null, slackConnected: false, pendingApprovals: 0, turns: [] }

interface Fence { expectedRuleID: string; expectedRevision: number }
type Handoff = Fence & ({ lookupRequestID: string } | { requestID: string })
type Loss = "accepted" | "unaccepted" | undefined

function fixture(loss: Loss) {
  const saved = new Map<string, AutomationRun>()
  const admissions: Handoff[] = []
  const checks: Handoff[] = []
  const account = { rule: rule as DailyScheduleRule | null, lookupDenied: false, user, agent }
  const base = new Map([
    ["/api/usage", { date: "2026-12-16", costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 1 }],
    ["/api/agent/preferences", { workspaceRepo: "", workspaceBranch: "main" }],
    ["/api/conversations", { conversations: [{ key: conversation, lastSeenAt: 1 }] }],
  ])

  function lookup(route: Route, body: Fence & { lookupRequestID: string }) {
    checks.push(body)
    assert.deepEqual(Object.keys(body).sort(), ["expectedRevision", "expectedRuleID", "lookupRequestID"])
    if (account.lookupDenied) return route.fulfill({ status: 403, json: { error: "Access to Work was revoked." } })
    const receipt = saved.get(body.lookupRequestID)
    if (account.rule && receipt?.ruleID === account.rule.ruleID) return route.fulfill({ json: { run: receipt } })
    if (body.expectedRuleID !== account.rule?.ruleID || body.expectedRevision !== account.rule?.revision) {
      return route.fulfill({ status: 409, json: { code: "AUTOMATION_RULE_STALE", error: "The automation changed. Refresh before trying again." } })
    }
    return route.fulfill({ status: 404, json: { code: "AUTOMATION_RUN_UNCONFIRMED" } })
  }

  function admit(route: Route, body: Fence & { requestID: string }) {
    admissions.push(body)
    assert.deepEqual(Object.keys(body).sort(), ["expectedRevision", "expectedRuleID", "requestID"])
    const first = admissions.length === 1
    if (first && loss === "unaccepted") return route.abort("failed")
    const past = saved.get(body.requestID)
    if (past) return route.fulfill({ json: { run: past } })
    const run: AutomationRun = { runID: crypto.randomUUID(), trigger: "manual", ruleID: body.expectedRuleID,
      ruleRevision: body.expectedRevision, localDate: null, dueAt: null, at: Date.UTC(2026, 11, 16),
      status: "queued", turnID: "turn_" + crypto.randomUUID() }
    saved.set(body.requestID, run)
    if (first && loss === "accepted") return route.abort("failed")
    return route.fulfill({ status: 202, json: { run } })
  }

  function runRoute(route: Route, url: URL) {
    assert.equal(route.request().method(), "POST")
    const body = route.request().postDataJSON() as Handoff
    if ("lookupRequestID" in body) {
      assert.equal(url.searchParams.get("lookup"), "1")
      return lookup(route, body)
    }
    assert.equal(url.searchParams.has("lookup"), false)
    return admit(route, body)
  }

  function workRoute(route: Route, url: URL) {
    const path = url.pathname
    if (path.endsWith("/turns")) return route.fulfill({ json: emptyWork })
    if (path.endsWith("/workspace/automation/run")) return runRoute(route, url)
    if (path.endsWith("/workspace/automation")) return route.fulfill({ json: {
      rule: account.rule, scope, nextRun: null, runs: [...saved.values()], slackDelivery: false,
    } })
    if (path.endsWith("/workspace/repository")) return route.fulfill({ json: { workspaceRepository: null } })
    return route.fulfill({ status: 404, json: { error: "Fixture endpoint unavailable." } })
  }

  function intercept(route: Route) {
    const request = route.request()
    const url = new URL(request.url()), path = url.pathname
    if (url.origin !== origin) return route.abort()
    if (!path.startsWith("/api/")) return route.fulfill({ path: resolve(directory, "." + (path === "/workspace/" ? "/workspace/index.html" : path)) })
    assert.equal(request.headers().authorization, undefined)
    if (path === "/api/session") return route.fulfill({ json: { user: account.user, session: { id: "recovery-fixture" },
      csrfToken: csrf, binding: account.agent, agents: [account.agent] } })
    if (request.method() !== "GET") assert.equal(request.headers()["x-csrf-token"], csrf)
    const value = base.get(path)
    if (value) return route.fulfill({ json: value })
    if (path.startsWith("/api/conversations/")) assert.equal(decodeURIComponent(path.split("/")[3] ?? ""), conversation)
    return workRoute(route, url)
  }

  return { account, admissions, checks, saved, intercept }
}

type Fixture = ReturnType<typeof fixture>
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })

async function openAutomation(page: Page) {
  await button(page, "Open conversation " + conversation).click()
  await page.getByText("Automations", { exact: true }).click()
}

async function lost(page: Page, data: Fixture) {
  await button(page, "Run now").click()
  await button(page, "Check previous run").waitFor()
  const first = data.admissions[0]
  assert(first && "requestID" in first)
  return first.requestID
}

async function savedIdentity(page: Page) {
  return page.evaluate(() => Object.entries(sessionStorage).find(([key]) => key.startsWith("aboiteau.work.automation.v1.")))
}

async function lostAccepted(page: Page, data: Fixture) {
  const requestID = await lost(page, data)
  const identity = await savedIdentity(page)
  assert(identity?.[1].includes(requestID))
  assert(!identity[1].includes(csrf) && !identity[1].includes(rule.task))
  data.account.rule = { ...rule, revision: rule.revision + 1 }
  if (page.viewportSize()?.width === 320) await page.reload()
  else await button(page, "Close conversation").click()
  await openAutomation(page)
  const action = button(page, "Check previous run")
  await action.focus()
  await page.keyboard.press("Enter")
  const result = page.getByText(/Previous request confirmed/)
  await result.waitFor()
  assert(await result.evaluate(node => node === document.activeElement))
  assert(await button(page, "View turn").first().isVisible())
  assert.equal(data.admissions.length, 1)
  assert.deepEqual(data.checks, [{ lookupRequestID: requestID, expectedRuleID: rule.ruleID, expectedRevision: rule.revision }])
  assert.equal(await savedIdentity(page), undefined)
}

async function copiedTab(page: Page, data: Fixture) {
  const requestID = await lost(page, data)
  const storage = await savedIdentity(page)
  assert(storage)
  const second = await page.context().newPage()
  await second.route("**/*", data.intercept)
  await second.addInitScript(([key, value]) => sessionStorage.setItem(key, value), storage)
  await second.goto(origin + "/workspace/")
  await openAutomation(second)
  for (const tab of [page, second]) {
    await button(tab, "Check previous run").click()
    await button(tab, "Retry this run").waitFor()
  }
  assert.equal(data.admissions.length, 1)
  assert.equal(data.saved.size, 0)
  for (const tab of [second, page]) {
    await button(tab, "Retry this run").click()
    await tab.getByText(/Previous request confirmed/).waitFor()
  }
  assert.deepEqual(data.admissions.map(body => "requestID" in body && body.requestID), [requestID, requestID, requestID])
  assert.equal(data.saved.size, 1)
  await second.close()
}

async function stale(page: Page, data: Fixture) {
  await lost(page, data)
  data.account.rule = null
  await page.reload()
  await openAutomation(page)
  await button(page, "Check previous run").click()
  await page.getByText("The automation changed. Refresh before trying again.", { exact: true }).waitFor()
  assert(await button(page, "Retry this run").isHidden())
  assert.equal(data.admissions.length, 1)
}

async function revoked(page: Page, data: Fixture) {
  await lost(page, data)
  data.account.lookupDenied = true
  await button(page, "Check previous run").click()
  await page.getByText("Access to Work was revoked.", { exact: true }).waitFor()
  assert(await button(page, "Retry this run").isHidden())
  assert.equal(data.admissions.length, 1)
}

async function switchedUser(page: Page, data: Fixture) {
  const requestID = await lost(page, data)
  data.account.user = { id: "other-reviewer", email: "other@example.invalid" }
  await page.reload()
  await openAutomation(page)
  await button(page, "Run now").waitFor()
  assert(await button(page, "Check previous run").isHidden())
  assert.equal(data.checks.length, 0)
  assert.equal(data.admissions.length, 1)

  data.account.user = user
  await page.reload()
  await openAutomation(page)
  await button(page, "Check previous run").click()
  await page.getByText(/Previous request confirmed/).waitFor()
  assert(data.checks.some(body => "lookupRequestID" in body && body.lookupRequestID === requestID))
  assert.equal(data.admissions.length, 1)
}

async function storageUnavailable(page: Page, data: Fixture) {
  await page.evaluate(() => {
    const original = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("aboiteau.work.automation.v1.")) throw new DOMException("Storage is unavailable", "QuotaExceededError")
      original.call(this, key, value)
    }
  })
  await button(page, "Run now").click()
  await page.getByText("This tab could not save run recovery. The run was not started.", { exact: true }).waitFor()
  assert.equal(data.admissions.length, 0)
}

async function scenario(
  browser: Browser, width: number, loss: Loss, run: (page: Page, options: Fixture) => Promise<void>,
) {
  const data = fixture(loss)
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width, height: width === 320 ? 568 : 800 } })
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    page.setDefaultTimeout(6000)
    await page.route("**/*", data.intercept)
    await page.goto(origin + "/workspace/")
    await openAutomation(page)
    await run(page, data)
    assert.deepEqual(errors, [])
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Work overflows the viewport")
    console.log("PASS " + run.name + " (" + width + "px)")
  } finally { await context.close() }
}

const browser = await chromium.launch({ headless: true,
  ...(Bun.env.PLAYWRIGHT_CHANNEL ? { channel: Bun.env.PLAYWRIGHT_CHANNEL } : {}) })
try {
  await scenario(browser, 320, "accepted", lostAccepted)
  await scenario(browser, 1240, "accepted", lostAccepted)
  await scenario(browser, 1240, "unaccepted", copiedTab)
  await scenario(browser, 320, "accepted", stale)
  await scenario(browser, 1240, "accepted", revoked)
  await scenario(browser, 1240, "accepted", switchedUser)
  await scenario(browser, 320, undefined, storageUnavailable)
} finally { await browser.close() }
