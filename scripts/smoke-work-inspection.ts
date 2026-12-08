import assert from "node:assert/strict"
import { resolve } from "node:path"
import { chromium, type Page, type Route } from "playwright"

// Disposable browser conformance fixture for Now 2 / #142 (Slot 2).
// Run after `bun run build:ui`. Real Chromium + real built Work bundle;
// all API traffic is intercepted and answered synthetically in-process.
// No network, no deployment, no real credentials: the bearer is a synthetic
// fixture token and every response below is canned. This proves the browser
// half (exact scoped choices, reconnect survival, stale-answer surfacing);
// grant audit/auto-apply/expiry enforcement is Worker-level evidence in
// test/repository-inspection.test.ts. Hosted full-stack proof remains G1-C.

const publicDirectory = resolve(import.meta.dir, "../public")
const origin = "https://workspace-inspection.invalid"
const token = "synthetic-inspection-fixture-token"
const turnID = "turn_inspection_fixture"
const questionID = "per_inspection_fixture"

const overview = { date: "2026-12-07", costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 1 }

interface AnswerCall { questionID: string; body: Record<string, unknown> }

function runningWork(pendingApprovals: number) {
  return {
    phase: "running",
    activeTurnID: turnID,
    queueDepth: 0,
    settlementBlocked: false,
    checkpointAt: null,
    sourceRecovery: null,
    sessionID: "ses_inspection_fixture",
    slackConnected: false,
    progress: [],
    attention: pendingApprovals > 0 ? "approval" : null,
    pendingApprovals,
    turns: [{
      id: turnID, state: "running", acceptedAt: "2026-12-07",
      accounting: { state: "held" },
      cancellation: { requested: false, observedStop: false, settled: false },
      queuePosition: null,
    }],
  }
}

function fixture(answerStatus: number, answerJson: object | undefined) {
  const answers: AnswerCall[] = []
  let answered = false
  let seenConversation = ""
  function interaction(route: Route, path: string): boolean {
    const answer = /\/questions\/([^/]+)$/.exec(path)?.[1]
    if (answer && route.request().method() === "POST") {
      answers.push({ questionID: decodeURIComponent(answer), body: route.request().postDataJSON() as Record<string, unknown> })
      answered = true
      route.fulfill(answerStatus === 204 ? { status: 204 } : { status: answerStatus, json: answerJson })
      return true
    }
    if (!path.endsWith("/questions")) return false
    route.fulfill({
      json: {
        questions: answered ? [] : [{
          kind: "permission", id: questionID,
          prompt: "repository_inspection: README.md",
          options: ["once", "allow_repository_inspection", "reject"],
          turnID,
        }],
      },
    })
    return true
  }

  function authenticate(route: Route, path: string) {
    if (route.request().headers()["authorization"] !== `Bearer ${token}`) {
      return route.fulfill({ status: 401, json: { error: "unauthorized" } })
    }
    if (path === "/api/usage") return route.fulfill({ json: overview })
    const scoped = /^\/api\/conversations\/([^/]+)\//.exec(path)?.[1]
    if (scoped) seenConversation = decodeURIComponent(scoped)
    if (path === "/api/conversations") {
      return route.fulfill({
        json: { conversations: seenConversation ? [{ key: seenConversation, lastSeenAt: 1 }] : [] },
      })
    }
    if (path.endsWith("/turns")) return route.fulfill({ json: runningWork(answered ? 0 : 1) })
    if (interaction(route, path)) return
    return route.fulfill({ status: 404, json: { error: "fixture endpoint unavailable" } })
  }
  function intercept(route: Route) {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname.startsWith("/api/")) return authenticate(route, url.pathname)
    const path = url.pathname === "/workspace/" ? "/workspace/index.html" : url.pathname
    return route.fulfill({ path: resolve(publicDirectory, "." + path) })
  }
  return { answers, intercept, conversation: () => seenConversation }
}

async function connect(page: Page) {
  await page.getByLabel("Deployment API token (required)").fill(token)
  await page.getByRole("button", { name: "Connect workspace", exact: true }).click()
  await page.getByRole("button", { name: "New conversation", exact: true }).click()
}

interface Scenario {
  name: string
  answerStatus: number
  answerJson: object | undefined
  check: (page: Page, f: ReturnType<typeof fixture>) => Promise<void>
}

async function scenario(browser: Awaited<ReturnType<typeof chromium.launch>>, { name, answerStatus, answerJson, check }: Scenario) {
  const context = await browser.newContext({ serviceWorkers: "block" })
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.setDefaultTimeout(5000)
    const f = fixture(answerStatus, answerJson)
    await page.route("**/*", f.intercept)
    await page.goto(`${origin}/workspace/`)
    await connect(page)
    await check(page, f)
    assert.deepEqual(errors, [], "Unexpected exceptions in the Work page.")
    console.log(`PASS ${name}`)
  } finally {
    await context.close()
  }
}

const card = (page: Page) => page.locator(".question-card")
const choice = (page: Page, label: string) => page.locator("label.question-option", { hasText: label })

async function exactChoicesSurviveReconnect(page: Page, f: ReturnType<typeof fixture>) {
  await card(page).waitFor()
  const optionTexts = await page.locator("label.question-option").allTextContents()
  assert.deepEqual(optionTexts.map((t) => t.trim()), ["Allow once", "Allow repository inspection", "Reject"],
    "Inspection card must offer exactly the advertised choices (no Always).")

  // Reconnect: full reload must re-present the same pending request choices.
  await page.reload()
  await page.waitForTimeout(1500)
  if (process.env.SMOKE_DEBUG) console.log("AFTER-RELOAD-TEXT:", (await page.locator("body").innerText()).slice(0, 1200))
  assert(f.conversation(), "fixture saw no conversation key")
  if (process.env.SMOKE_DEBUG) {
    const row = await page.locator("body").evaluate((body, key) => {
      const el = [...body.querySelectorAll("*")].find((n) => n.childNodes.length && [...n.childNodes].some((c) => c.nodeType === 3 && c.textContent?.trim() === key))
      return el?.parentElement?.parentElement?.outerHTML?.slice(0, 1500) ?? "ROW-NOT-FOUND"
    }, f.conversation())
    console.log("ROW-HTML:", row)
  }
  await page.locator("button, a", { hasText: "Open" }).last().click()
  await page.waitForTimeout(1500)
  if (process.env.SMOKE_DEBUG) console.log("AFTER-REOPEN-TEXT:", (await page.locator("body").innerText()).slice(0, 2000))
  await card(page).waitFor()
  const afterReload = await page.locator("label.question-option").allTextContents()
  assert.deepEqual(afterReload.map((t) => t.trim()), ["Allow once", "Allow repository inspection", "Reject"])
  assert.equal(f.answers.length, 0, "Reload/reconnect alone must not answer.")

  await choice(page, "Allow repository inspection").locator("input").check()
  await page.getByRole("button", { name: "Send decision", exact: true }).click()
  await page.getByText(/Answer sent\./).waitFor()
  assert.equal(f.answers.length, 1)
  assert.equal(f.answers[0]?.questionID, questionID)
  assert.deepEqual(f.answers[0]?.body, { decision: "allow_repository_inspection", turnID })
}

async function staleAnswerSurfaces(page: Page, f: ReturnType<typeof fixture>) {
  await card(page).waitFor()
  await choice(page, "Allow repository inspection").locator("input").check()
  await page.getByRole("button", { name: "Send decision", exact: true }).click()
  await page.getByText(/no longer pending/i).waitFor()
  assert.equal(f.answers.length, 1)
  assert.deepEqual(f.answers[0]?.body, { decision: "allow_repository_inspection", turnID })
}

const browser = await chromium.launch(
  process.env.SMOKE_CHROMIUM_PATH ? { executablePath: process.env.SMOKE_CHROMIUM_PATH } : undefined,
)
try {
  await scenario(browser, {
    name: "exact scoped choices survive reconnect and send turn-checked answer",
    answerStatus: 204, answerJson: undefined, check: exactChoicesSurviveReconnect,
  })
  await scenario(browser, {
    name: "stale (expired) answer surfaces notice and reconciles",
    answerStatus: 409, answerJson: { error: "not_pending" }, check: staleAnswerSurfaces,
  })
} finally {
  await browser.close()
}
console.log("PASS smoke-work-inspection (browser-local grade: real Chromium + built bundle, intercepted synthetic API)")