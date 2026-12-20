import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import { chromium, type Browser, type Page } from "playwright"
import { WORK_REPLY_QUALIFICATION_KEY, WORK_REPLY_QUALIFICATION_ORIGIN as origin } from "./route"
import { createQualificationClient } from "./client"
import { armReplyObservation } from "./browser"
import type { PendingQuestion } from "../../src/questions"
import type { PublicTurn } from "../../src/turns"

const conversation = `/api/conversations/${encodeURIComponent(WORK_REPLY_QUALIFICATION_KEY)}`
const expectedBundle = "b3383057368b1b5d441378a9ba21fab50ba85fbdbffce7cffd0851cae790e388"
const rehearsalCap = 0.10
const terminal = new Set(["completed", "failed", "cancelled", "unknown"])
const model = "opencode/deepseek-v4.1-flash-free"

type Client = ReturnType<typeof createQualificationClient>
type ClientResponse = Awaited<ReturnType<Client["api"]>>
type Observer = Awaited<ReturnType<typeof armReplyObservation>>
type FaultReceipt = { turnID: string; bootID: string; sessionID: string; cursor: number; pendingApprovals: number }
type Usage = { budgetUSD: number; reservedUSD: number; costUSD: number }
type FaultCase = { client: Client; observer: Observer; before: FaultReceipt; cut: Awaited<ReturnType<Observer["read"]>> }
type Rehearsal = { client: Client; browser: Browser; apiToken: string; track: (turnID: string) => void }

function accepted(response: ClientResponse, path: string, allowed = [200]): Record<string, unknown> {
  assert(allowed.includes(response.status), `${path} returned HTTP ${response.status}`)
  return response.data
}

async function until<T>(label: string, read: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await read()
    if (result !== undefined) return result
    await delay(500)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function report(check: string, values: object) {
  console.log(JSON.stringify({ check, ...values }))
}

function turnPath(turnID: string) {
  return `${conversation}/turns/${encodeURIComponent(turnID)}`
}

async function readTurn(client: Client, turnID: string) {
  const body = accepted(await client.api(turnPath(turnID)), "turn status")
  const turn = body.turn as PublicTurn | undefined
  assert(turn?.id === turnID, "Turn status did not match the synthetic turn")
  return turn
}

async function inspect(client: Client, turnID: string) {
  const data = accepted(await client.fixture("inspect", { turnID }), "fixture inspect")
  const receipt = data as FaultReceipt
  assert(receipt.turnID === turnID && receipt.sessionID && receipt.bootID, "Fixture identity was incomplete")
  assert(Number.isSafeInteger(receipt.cursor) && receipt.cursor > 0 && receipt.pendingApprovals === 1)
  return receipt
}

async function readUsage(client: Client): Promise<Usage> {
  const usage = accepted(await client.api("/api/usage"), "usage") as Usage
  assert([usage.budgetUSD, usage.reservedUSD, usage.costUSD].every(Number.isFinite), "Usage values were incomplete")
  return usage
}

async function approval(client: Client, turnID: string, marker: string) {
  const response = await client.api(`${conversation}/questions`)
  if (response.status === 503) return undefined
  const questions = accepted(response, "questions").questions as PendingQuestion[]
  assert(Array.isArray(questions), "Question list was absent")
  return questions.find((item) => item.turnID === turnID && item.kind === "permission" && item.prompt.includes(marker))
}

async function submit(client: Client, text: string, track: (turnID: string) => void) {
  const body = { text, model, delivery: "queue", idempotencyKey: crypto.randomUUID() }
  const send = () => client.api(`${conversation}/messages`, { method: "POST", body, timeoutMs: 30_000 })
  const response = await send().catch(send)
  const retry = response.status === 409 && response.data.error === "admission_in_progress"
  const outcome = retry ? await until("same-key admission receipt", async () => {
    const replay = await send()
    return replay.status === 409 && replay.data.error === "admission_in_progress" ? undefined : replay
  }) : response
  const turn = outcome.data.turn as PublicTurn | undefined
  if (turn && /^turn_[\da-f-]{36}$/.test(turn.id)) track(turn.id)
  accepted(outcome, "synthetic submit", [200, 202])
  assert(turn && /^turn_[\da-f-]{36}$/.test(turn.id), "Synthetic submit returned no exact turn ID")
  return turn.id
}

async function openReply(page: Page, apiToken: string, turnID: string) {
  const bundle = page.waitForResponse((response) => response.url() === `${origin}/assets/workspace.js`)
  await page.goto(`${origin}/workspace/`)
  const digest = new Bun.CryptoHasher("sha256").update(await (await bundle).body()).digest("hex")
  assert.equal(digest, expectedBundle, "The served Work bundle must match the qualified E14 build")
  await page.getByLabel("Deployment API token (required)").fill(apiToken)
  await page.getByRole("button", { name: "Connect workspace", exact: true }).click()
  await page.getByRole("button", { name: `Open conversation ${WORK_REPLY_QUALIFICATION_KEY}`, exact: true }).click()
  const row = page.locator("li.work-turn").filter({ hasText: turnID })
  await row.getByText("Read reply", { exact: true }).click()
  return row.locator(".work-reply .chat-message > p")
}

async function runtimeGeneration(client: Client) {
  return until("running OpenCode generation", async () => {
    const data = accepted(await client.api(`${conversation}/debug`), "runtime identity")
    if (data.containerRunning === true && typeof data.runtimeGeneration === "string") return data.runtimeGeneration
  })
}

async function steer(client: Client, turnID: string, final: string) {
  const body = { delivery: "steer", text: `The optional rehearsal command is declined. Use no tools and finish this same turn. Reply with exactly ${final}.` }
  const response = accepted(await client.api(`${conversation}/messages`, { method: "POST", body }), "synthetic steering")
  assert.equal((response.turn as PublicTurn | undefined)?.id, turnID)
}

async function restart({ client, observer, before, cut }: FaultCase, final: string) {
  const generation = await runtimeGeneration(client)
  const result = await client.fixture("restart", before)
  assert.equal(result.status, 500, "The controller abort should end its own HTTP request")
  const after = await inspect(client, before.turnID)
  assert.notEqual(after.bootID, before.bootID, "Controller boot ID did not change")
  assert.deepEqual({ ...after, bootID: before.bootID }, before)
  assert.equal(await runtimeGeneration(client), generation, "OpenCode restarted with the controller")
  await steer(client, before.turnID, final)
  await observer.resume()
  const replay = await until("replay of steering across the controller restart", async () => {
    const streams = (await observer.read()).streams.slice(cut.streams.length)
    return streams.find(({ after, events: [first] }) => after === before.cursor &&
      first?.id === before.cursor + 1 && first.event === "steered" && first.turnID === before.turnID)
  })
  return { ...before, newBootID: after.bootID, runtimeGeneration: generation, replayedID: replay.events[0]?.id }
}

async function expire({ client, observer, before, cut }: FaultCase) {
  const result = accepted(await client.fixture("expire", before), "expire replay cursor")
  const { oldest, cursor } = result as { oldest: number; cursor: number }
  assert.equal(result.turnID, before.turnID)
  assert.equal(result.bootID, before.bootID)
  assert.equal(result.previousCursor, before.cursor)
  assert.equal(cursor, before.cursor + 201)
  assert.equal(oldest, before.cursor + 2)
  await observer.resume()
  await until("server reset, exact reply refresh and updated browser cursor", async () => {
    const { streams, snapshots } = await observer.read()
    const resumed = streams.slice(cut.streams.length)
    const reset = resumed.some((stream) => stream.after === before.cursor && stream.events[0]?.event === "reset")
    const refreshed = snapshots.slice(cut.snapshots.length).some((snapshot) => snapshot.status === 200 && snapshot.cursor === cursor)
    return reset && refreshed && resumed.some((stream) => stream.after === cursor) ? true : undefined
  })
  return { turnID: before.turnID, previousCursor: before.cursor, oldest, cursor }
}

async function reject(page: Page, permission: PendingQuestion) {
  const form = page.locator("form").filter({ hasText: permission.prompt })
  const response = page.waitForResponse((result) => result.request().method() === "POST" &&
    result.url() === `${origin}${conversation}/questions/${encodeURIComponent(permission.id)}`)
  await form.getByRole("radio", { name: "Reject", exact: true }).check()
  await form.getByRole("button", { name: "Send decision", exact: true }).click()
  const result = await response
  assert.equal(result.request().postDataJSON().decision, "reject")
  assert([200, 204].includes(result.status()), "Work did not acknowledge the synthetic rejection")
}

async function finish(client: Client, turnID: string, final: string, replyView: Awaited<ReturnType<typeof openReply>>) {
  const complete = await until("original turn settlement", async () => {
    const turn = await readTurn(client, turnID)
    return terminal.has(turn.state) && turn.accounting.state !== "held" ? turn : undefined
  }, 120_000)
  assert.equal(complete.state, "completed")
  assert.equal(complete.accounting.state, "settled")
  const reply = await client.api(`${turnPath(turnID)}/reply`)
  const data = accepted(reply, "retained final reply")
  assert.equal(data.replay, "retained")
  assert.equal(typeof data.reply === "string" ? data.reply.trim() : undefined, final)
  await until("browser final reply", async () => (await replyView.textContent())?.trim() === final ? true : undefined)
  assert(reply.cursor !== null, "The final reply did not expose a cursor")
  return reply.cursor
}

async function runCase(kind: "restart" | "expire", { client, browser, apiToken, track }: Rehearsal) {
  const marker = `WORK_REPLY_${crypto.randomUUID().slice(0, 8).toUpperCase()}`
  const first = `${marker}_OPEN`, command = `${marker}_OPTIONAL`, final = `${marker}_FINAL`
  const prompt = `Disposable Work reply rehearsal. As visible assistant text, write exactly ${first}. Then request approval for one optional shell call: printf '%s' '${command}'. Do not use another tool. If the operator rejects the optional command, finish this same turn and reply exactly ${final}.`
  const turnID = await submit(client, prompt, track)
  report("synthetic turn submitted", { kind, turnID })
  const context = await browser.newContext({ serviceWorkers: "block" })
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(30_000)
    await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    const observer = await armReplyObservation(page, { origin, eventsPath: `${conversation}/events`, replyPath: `${turnPath(turnID)}/reply` })
    const reply = await openReply(page, apiToken, turnID)
    const permission = await until("the synthetic approval", () => approval(client, turnID, command), 120_000)
    const before = await inspect(client, turnID)
    await until("selected reply and live cursor", async () => {
      const trace = await observer.read()
      const last = trace.streams.at(-1)
      if (!last || !(await reply.textContent())?.includes(first)) return
      const cursor = Math.max(last.after ?? 0, ...last.events.map((event) => event.id ?? 0))
      return cursor === before.cursor ? true : undefined
    })
    await observer.pause()
    const fault = { client, observer, before, cut: await observer.read() }
    const proof = kind === "restart" ? await restart(fault, final) : await expire(fault)

    const pending = await until("the approval after reconnect", () => approval(client, turnID, command))
    assert.equal(pending.id, permission.id, "The pending approval changed")
    assert((await reply.textContent())?.includes(first), "The visible reply disappeared on reconnect")
    if (kind === "expire") await steer(client, turnID, final)
    await reject(page, permission)
    const finalCursor = await finish(client, turnID, final, reply)
    report("qualified", { kind, workBundle: expectedBundle, permissionID: permission.id, ...proof, finalCursor })
  } finally {
    await context.close()
  }
}

async function cleanup(client: Client, turnIDs: string[]) {
  const errors: string[] = []
  for (const turnID of turnIDs) {
    await checkStep(errors, async () => {
      const turn = await readTurn(client, turnID)
      if (!terminal.has(turn.state)) {
        accepted(await client.api(`${turnPath(turnID)}/cancel`, { method: "POST", body: {} }), `cancel synthetic turn ${turnID}`, [200, 202])
      }
    })
  }
  const usage = await until("zero staging usage holds", async () => {
    const usage = await readUsage(client)
    return usage.reservedUSD === 0 ? usage : undefined
  }, 90_000).catch((error: unknown) => { throw new Error([...errors, explain(error)].join("\n")) })
  if (errors.length) throw new Error(errors.join("\n"))
  return usage
}

function explain(error: unknown) {
  return error instanceof Error ? error.message : "Rehearsal failed"
}

async function checkStep(errors: string[], task: () => Promise<void>) {
  try { await task() } catch (error) { errors.push(explain(error)) }
}

async function run(apiToken: string, fixtureToken: string) {
  const client = createQualificationClient(apiToken, fixtureToken)
  const probe = await client.fixture("inspect", {})
  assert.equal(probe.status, 400, "The dedicated fixture must accept its fixture key before starting work")
  const baseline = await readUsage(client)
  assert.equal(baseline.reservedUSD, 0, "The dedicated stage already has a usage hold")
  const initial = accepted(await client.api(`${conversation}/turns`), "fixture preflight")
  assert.equal(initial.activeTurnID, null, "The dedicated conversation already has an active turn")
  assert.equal(initial.queueDepth, 0, "The dedicated conversation already has queued work")
  const originalIDs = new Set((initial.turns as PublicTurn[]).map((turn) => turn.id))
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "chrome", headless: true })
  const turnIDs: string[] = []
  const errors: string[] = []
  try {
    accepted(await client.api("/api/settings", { method: "PUT", body: { dailyBudgetUSD: rehearsalCap } }), "staging budget")
    const rehearsal = { client, browser, apiToken, track: (id: string) => turnIDs.push(id) }
    for (const kind of ["restart", "expire"] as const) await runCase(kind, rehearsal)
    const result = accepted(await client.api(`${conversation}/turns`), "fixture turn history")
    const observed = (result.turns as PublicTurn[]).filter((turn) => !originalIDs.has(turn.id)).map((turn) => turn.id)
    assert.deepEqual(new Set(observed), new Set(turnIDs), "Rehearsal began unexpected turns")
  } catch (error) {
    errors.push(explain(error))
  } finally {
    await checkStep(errors, () => browser.close())
    await checkStep(errors, async () => {
      accepted(await client.api("/api/settings", { method: "PUT", body: { dailyBudgetUSD: baseline.budgetUSD } }), "restore staging budget")
    })
    await checkStep(errors, async () => {
      const usage = await cleanup(client, turnIDs)
      assert.equal(usage.budgetUSD, baseline.budgetUSD)
      assert.equal(usage.costUSD, baseline.costUSD)
      report("staging accounting", { turnIDs, ...usage })
    })
  }
  if (errors.length) throw new Error(errors.join("\n"))
}

if (import.meta.main) {
  const help = "Usage: WORK_REPLY_API_KEY=<staging API token> WORK_REPLY_FIXTURE_TOKEN=<separate fixture key> bun scripts/work-reply-qualification/rehearse.ts"
  const [arg] = process.argv.slice(2)
  const apiToken = process.env.WORK_REPLY_API_KEY
  const fixtureToken = process.env.WORK_REPLY_FIXTURE_TOKEN
  if (arg === "--help") console.log(help)
  else if (arg || !apiToken || !fixtureToken || fixtureToken.length < 32 || fixtureToken === apiToken) {
    console.error(help)
    process.exitCode = 1
  } else {
    await run(apiToken, fixtureToken).catch((error: unknown) => {
      console.error(explain(error).replaceAll(apiToken, "[redacted]").replaceAll(fixtureToken, "[redacted]"))
      process.exitCode = 1
    })
  }
}
