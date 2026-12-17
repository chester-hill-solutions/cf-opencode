import { DurableObject } from "cloudflare:workers"
import { OpenCodeWorkerd } from "@opencode/sdk/workerd"
import { OpenCodeHarness, type OpenCodeLogEvent } from "agents/harness/opencode"
import { Lifecycle } from "agents/lifecycle"
import { turnDigest } from "../../../src/turns"
import type { MessageInfo } from "../../../src/messages"
import type { Settings } from "../../../src/settings-do"
import type { ConversationState } from "../../../src/conversation-state"
import { durableUsageEvent } from "../../../src/usage"
import { createHarnessAccounting } from "./accounting"
import { fixturePlugin, modelID, providerID } from "./provider"

type Bindings = { PROBE: DurableObjectNamespace<Probe>; SETTINGS: DurableObjectNamespace<Settings> }
const directOperationId = "aboiteau-hybrid-receipt-probe"
const codemodeOperationId = "aboiteau-hybrid-codemode-probe"
const accountingPrompt = "Use CodeMode to read both scoped synthetic values and return them joined with a colon."

export class Probe extends DurableObject<Bindings> {
  private readonly instance = crypto.randomUUID()
  private cut?: { accepted: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> }
  private readonly harness = new OpenCodeHarness({
    opencode: ({ storage }) => OpenCodeWorkerd.create({
      storage, models: { fetch: false },
      fetch: async () => { throw new Error("external fetch refused") },
      config: { default_agent: "build", compaction: { background: false }, agents: { title: { disabled: true } } },
      plugins: [fixturePlugin(async () => {
        await this.increment("toolReads", 1)
        const fixture = await this.ctx.storage.get<string>("fixture")
        if (fixture === undefined) throw new Error("fixture was not initialized")
        return fixture
      }, async key => {
        await this.increment(`synthetic${key}`, 1)
        return key === "alpha" ? "alpha-7" : "beta-11"
      }, async () => {
        await this.increment("modelCalls", 2)
        if (this.cut) {
          this.cut.accepted.resolve()
          await this.cut.release.promise
        }
      })],
    }),
    defaults: { model: { providerID, id: modelID }, agent: "build" },
  })
  private readonly lifecycle = Lifecycle.install(this).use(this.harness)

  private async increment(key: string, limit: number) {
    const count = await this.ctx.storage.transaction(async tx => {
      const next = (await tx.get<number>(key) ?? 0) + 1
      await tx.put(key, next)
      return next
    })
    if (count > limit) throw new Error(key + " exceeded the fixed fixture budget")
  }

  async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url)
    if (request.method !== "POST" || !["/drop", "/resume", "/submit", "/submit-codemode", "/accounting/start", "/accounting/reconcile"].includes(pathname)) return new Response(null, { status: 404 })
    if (this.ctx.container) throw new Error("probe requires a host without a task VM binding")
    await this.lifecycle.start()
    await this.ensureFixture()
    if (pathname === "/accounting/start") return this.startAccounting()
    if (pathname === "/accounting/reconcile") return this.reconcileAccounting()
    if (pathname === "/resume") {
      const after = Number(searchParams.get("after"))
      if (!Number.isSafeInteger(after) || after <= 0) return new Response(null, { status: 400 })
      const session = this.harness.session("ses_root")
      const { rows, usage } = await collectSession(session, { after })
      return Response.json({ instance: this.instance, rows, usage,
        history: await messageIDs(session), modelCalls: await this.ctx.storage.get("modelCalls"),
        toolReads: await this.ctx.storage.get("toolReads") })
    }
    if (pathname === "/drop") this.cut = { accepted: Promise.withResolvers(), release: Promise.withResolvers() }
    return this.submitScenario(pathname === "/submit-codemode")
  }

  private async ensureFixture() {
    if (await this.ctx.storage.get<string>("fixture")) return
    await this.ctx.storage.put("fixture", crypto.randomUUID())
  }

  private async submitScenario(codemode: boolean) {
    const operationId = codemode ? codemodeOperationId : directOperationId
    const prompt = codemode
      ? "Use CodeMode to read both scoped synthetic values and return them joined with a colon."
      : "Read the fixture and return its exact value."
    const receipt = await this.harness.submit(prompt, { operationId })
    const session = this.harness.session(receipt.session)
    let prefix
    if (this.cut) {
      try {
        await this.cut.accepted.promise
        prefix = (await collectSession(session, { after: 0, follow: true })).rows
      } finally {
        this.cut.release.resolve()
        this.cut = undefined
      }
    }
    const result = await this.harness.wait(operationId, { signal: AbortSignal.timeout(30000) })
    const { events, usage, rows } = await collectSession(session, { codemode, after: prefix ? 0 : undefined })
    const replay = prefix && { prefix, full: rows, history: await messageIDs(session) }
    return Response.json({ instance: this.instance, receipt, result, events, usage, replay,
      fixture: await this.ctx.storage.get("fixture"), modelCalls: await this.ctx.storage.get("modelCalls"),
      toolReads: await this.ctx.storage.get("toolReads"),
      syntheticAlpha: await this.ctx.storage.get("syntheticalpha"),
      syntheticBeta: await this.ctx.storage.get("syntheticbeta"), nativeBinding: Boolean(this.ctx.container), codemode })
  }

  private accountingServices() {
    const settings = this.env.SETTINGS.getByName("global")
    return createHarnessAccounting({
      conversationID: this.ctx.id.toString(), storage: this.ctx.storage, settings, harness: this.harness,
      ackWasDropped: async () => await this.ctx.storage.get<boolean>("usageAckDropped") === true,
      markAckDropped: async () => { await this.ctx.storage.put("usageAckDropped", true) },
    })
  }

  private async startAccounting() {
    const { store, budget, usage } = this.accountingServices()
    const session = this.harness.session()
    await store.setSession(session.id, "http")
    const acquired = await budget.acquire()
    if (acquired.kind !== "granted") throw new Error(`accounting reservation was not granted: ${acquired.kind}`)
    const reservation = acquired.reservation
    const turn = {
      id: `turn-${crypto.randomUUID()}`, state: "accepted" as const, acceptedAt: Date.now(),
      delivery: "steer" as const, digest: await turnDigest({ text: accountingPrompt, delivery: "http" }),
    }
    const baseline = [...await session.messages()].reverse().find(message => message.type === "assistant")?.id
    if (!await budget.markDispatched(reservation, baseline, { turn })) throw new Error("accounting reservation did not dispatch")
    const receipt = await this.harness.submit(accountingPrompt, { operationId: reservation.reservationID })
    const result = await this.harness.wait(reservation.reservationID, { signal: AbortSignal.timeout(30000) })
    const messages = await session.messages()
    let droppedError: string | undefined
    try {
      await usage.recordContext(messages as unknown as MessageInfo[])
    } catch (error) {
      droppedError = error instanceof Error ? error.message : String(error)
    }
    if (!droppedError?.includes("usage report was rejected: 503") ||
      await this.ctx.storage.get<boolean>("usageAckDropped") !== true) {
      throw new Error(`first accounting phase did not lose the forwarded usage acknowledgement: ${droppedError ?? "no error"}`)
    }
    const state = await store.get()
    const today = await settingsJSON(this.env.SETTINGS.getByName("global"), "/usage/today")
    return Response.json({ stage: "ack-dropped", instance: this.instance, receipt, result, droppedError,
      reservationID: reservation.reservationID, date: reservation.date, turnID: state.turnID,
      reservation: state.budgetReservation, usageError: state.usageError, today,
      modelCalls: await this.ctx.storage.get("modelCalls"), syntheticAlpha: await this.ctx.storage.get("syntheticalpha"),
      syntheticBeta: await this.ctx.storage.get("syntheticbeta"), nativeBinding: Boolean(this.ctx.container) })
  }

  private async reconcileAccounting() {
    const { store, budget, usage } = this.accountingServices()
    const stateBefore = await store.get()
    const session = this.harness.session(stateBefore.sessionID)
    const messages = await session.messages()
    await usage.recordContext(messages as unknown as MessageInfo[])
    const state = await store.get()
    const reservation = terminalReservation(stateBefore, state, session.id)
    const terminal = state.usageTerminal
    const execution = state.usageExecution
    const released = await budget.release(reservation)
    if (!released) throw new Error("terminal accounting hold was not released")
    const ledger = await usage.ledger(reservation.reservationID)
    const today = await settingsJSON(this.env.SETTINGS.getByName("global"), "/usage/today")
    const accountingSnapshot = await settingsJSON(this.env.SETTINGS.getByName("global"),
      `/usage/reconciliation?conversationID=${encodeURIComponent(this.ctx.id.toString())}&sessionID=${encodeURIComponent(session.id)}&reservationID=${encodeURIComponent(reservation.reservationID)}`)
    const result = await this.harness.wait(reservation.reservationID, { signal: AbortSignal.timeout(30000) })
    const afterRelease = await store.get()
    return Response.json({ stage: "reconciled", instance: this.instance, operationId: reservation.reservationID,
      result, turnID: state.turnID, terminal, execution, reservationBeforeRelease: reservation,
      reservationAfterRelease: afterRelease.budgetReservation ?? null, retirement: ledger.retirement,
      usageRows: ledger.rows, accountingSnapshot,
      today, modelCalls: await this.ctx.storage.get("modelCalls"), syntheticAlpha: await this.ctx.storage.get("syntheticalpha"),
      syntheticBeta: await this.ctx.storage.get("syntheticbeta"), nativeBinding: Boolean(this.ctx.container) })
  }
}

type Session = ReturnType<OpenCodeHarness["session"]>

async function messageIDs(session: Session) {
  return (await session.history()).map(message => ({ type: message.type, id: message.id }))
}

function identityEnvelope({ type, id, durable, data }: Exclude<OpenCodeLogEvent, { type: "log.synced" }>) {
  return { type, id, durable, data: {
    sessionID: "sessionID" in data ? data.sessionID : undefined,
    inboxID: "inboxID" in data ? data.inboxID : undefined,
    assistantMessageID: "assistantMessageID" in data ? data.assistantMessageID : undefined,
  } }
}

// Keep only the identity envelope for replay. Use the SDK's actual watermark.
async function collectSession(session: Session, options: { after?: number; follow?: boolean; codemode?: boolean }) {
  const { after, follow, codemode } = options
  const events = [], rows = [], usage = []
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)])
  for await (const event of session.log({ after, follow, signal })) {
    if (event.type === "log.synced") {
      rows.push(event)
      if (follow) controller.abort()
      break
    }
    const report = durableUsageEvent(event, session.id)
    if (report) usage.push(report)
    const { type, id, durable } = event
    events.push({ id, seq: durable.seq, type,
      ...(codemode && type.startsWith("session.tool.") ? { detail: event } : {}) })
    if (after !== undefined) {
      rows.push(identityEnvelope(event))
      if (rows.length > 32) throw new Error("unexpected replay length")
    }
  }
  return { events, rows, usage }
}

export default {
  fetch(request: Request, env: Bindings) {
    const pathname = new URL(request.url).pathname
    const name = pathname.startsWith("/accounting/") ? "accounting" : pathname === "/submit-codemode" ? "codemode" : "one-task"
    return env.PROBE.getByName(name).fetch(request)
  },
}

export { Settings } from "../../../src/settings-do"

async function settingsJSON(settings: Pick<DurableObjectStub<Settings>, "fetch">, path: string) {
  const response = await settings.fetch(`https://settings${path}`)
  if (!response.ok) throw new Error(`Settings ${path} returned ${response.status}`)
  return response.json()
}

function terminalReservation(
  before: ConversationState,
  after: ConversationState,
  sessionID: string,
) {
  const reservation = dispatchedReservation(before, after)
  if (after.turnID !== before.turnID) throw new Error("accounting replay changed the turn owner")
  terminalExecution(after, sessionID)
  return reservation
}

function dispatchedReservation(before: ConversationState, after: ConversationState) {
  const reservation = after.budgetReservation
  if (!reservation?.dispatched || reservation.reservationID !== before.budgetReservation?.reservationID) {
    throw new Error("accounting replay changed the dispatched hold")
  }
  return reservation
}

function terminalExecution(state: ConversationState, sessionID: string) {
  const terminal = state.usageTerminal
  const execution = state.usageExecution
  if (!terminal || terminal.sessionID !== sessionID || !terminal.assistantMessageID) {
    throw new Error("accounting replay lacks terminal usage proof")
  }
  if (!execution || execution.sessionID !== sessionID || execution.terminalOutcome !== "succeeded" ||
    execution.terminalSeq <= terminal.seq) throw new Error("accounting replay lacks terminal execution proof")
}
