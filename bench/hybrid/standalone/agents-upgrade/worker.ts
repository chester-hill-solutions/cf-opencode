import { DurableObject } from "cloudflare:workers"
import { Lifecycle } from "agents/lifecycle"
import { ConversationScheduler } from "../../../../src/conversation/scheduler"
import { newTurn } from "../../../../src/turns"
import { ConversationStore } from "../../../../src/state"
import { parseConversationJobPayload } from "../../../../src/conversation/job-descriptors"

async function submit(operationID: string) {
  // Miniflare records the operation outside the actor before acknowledging it.
  const accepted = await fetch(SYNTHETIC_ACCEPT_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ operationID }),
    redirect: "manual",
  })
  if (!accepted.ok) throw new Error("synthetic acceptance witness refused")
  const receipt = await accepted.json() as { accepted?: unknown; operationID?: unknown }
  if (receipt.accepted !== true || receipt.operationID !== operationID) throw new Error("synthetic acceptance acknowledgement mismatch")
}

interface TrialState {
  id: string
  entries: number
  sends: number
  retriedAt?: number
}

const ORIGINAL = "original"
const RESERVATION_DATE = "2026-12-20"
const SYNTHETIC_ACCEPT_URL = "https://agents-qualification.fixture/v1/submit"

/**
 * Disposable real Lifecycle queue fixture. The queue schema, claim/recovery,
 * physical alarm, mark-dispatched guard and job-error callback come from the
 * installed Agents package plus production ConversationScheduler.
 */
export class Trial extends DurableObject {
  private readonly lifecycle: Lifecycle
  private readonly store: ConversationStore
  private readonly scheduler: ConversationScheduler

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env)
    this.lifecycle = new Lifecycle(this)
    this.store = new ConversationStore(ctx.storage)
    const handoff = (env as { CUT?: string }).CUT === "handoff"
    this.scheduler = new ConversationScheduler({
      storage: ctx.storage,
      store: this.store,
      waitUntil: promise => ctx.waitUntil(promise),
      adoptLeaseIfNeeded: async () => {},
      work: {
        turnObserve: async () => undefined,
        admissionRetry: async payload => handoff ? this.interrupt(payload.queueID) : undefined,
        checkpointRetry: async () => undefined,
        recoveryWake: async () => undefined,
        leaseRenew: async () => undefined,
      },
    })
    const jobs = this.scheduler.capability
    const originalOnJob = jobs.onJob.bind(jobs)
    if (!handoff) jobs.onJob = async context => {
      await this.interrupt(parseConversationJobPayload(context.job.payload).queueID)
      return originalOnJob(context)
    }
    this.lifecycle.use(jobs)
  }

  private async interrupt(queueID?: string) {
    const state = await this.ctx.storage.get<TrialState>("trial")
    if (!state || queueID !== state.id) throw new Error("wrong operation identity")
    state.entries++
    if (state.entries === 4) state.retriedAt = Date.now()
    if (state.id === ORIGINAL && state.entries > 1 &&
      await this.store.markBudgetReservationDispatched(state.id, RESERVATION_DATE, undefined, { queueID })) {
      await submit(state.id)
      state.sends++
      await this.store.patch({ phase: "settling", settlementError: "acceptance unknown" })
    }
    await this.ctx.storage.put("trial", state)
    if (state.id === ORIGINAL && state.entries <= 3) {
      // Persist the callback's partial effects, then simulate an isolate reset.
      await this.ctx.storage.sync()
      this.ctx.abort("fixture reset")
    }
    return undefined
  }

  fetch(request: Request): Promise<Response> { return this.lifecycle.fetch(request) }
  alarm(): Promise<void> { return this.lifecycle.alarm() }

  async onRequest(request: Request): Promise<Response> {
    const storage = this.ctx.storage
    const path = new URL(request.url).pathname
    const id = this.ctx.id.name
    if (!id) throw new Error("named object required")
    if (path === "/seed") {
      if (id === ORIGINAL) {
        const turn = newTurn({ delivery: "queue", digest: "synthetic", state: "queued", queueID: id })
        await this.store.patch({
          turns: [turn],
          queue: [{ id, turnID: turn.id, text: "synthetic", source: "http", enqueuedAt: Date.now(), attempts: 0, nextAttemptAt: Date.now() }],
          budgetReservation: { reservationID: ORIGINAL, date: RESERVATION_DATE, dispatched: false },
        })
      }
      await storage.put("trial", { id, entries: 0, sends: 0 } satisfies TrialState)
      await this.scheduler.schedule("admission:retry", Date.now() + 600_000, { queueID: id })
    }
    if (path === "/drive") {
      // Force only the SDK due/hung-job clocks to exercise reset recovery. This
      // is never reported as real elapsed time for the 30-second retry backoff.
      const now = Date.now()
      // In the handoff case only, expire the matching application lease too.
      const claims = await storage.get<Record<string, { until: number }>>("conversationJobClaims")
      if (claims?.["admission:retry"]) {
        claims["admission:retry"].until = now - 1000
        await storage.put("conversationJobClaims", claims)
      }
      storage.sql.exec(
        "UPDATE cf_agents_jobs SET time = ?, execution_started_at = CASE WHEN running = 1 THEN ? ELSE execution_started_at END WHERE id = ?",
        now - 1_000, now - 120_000, "admission:retry",
      )
      await this.alarm()
    }
    const columns = storage.sql.exec<{ name: string }>("PRAGMA table_info(cf_agents_jobs)").toArray().map(column => column.name)
    const rows = storage.sql.exec<Record<string, SqlStorageValue>>(
      "SELECT * FROM cf_agents_jobs WHERE id = ?", "admission:retry",
    ).toArray()
    const state = await this.store.get()
    return Response.json({
      trial: await storage.get<TrialState>("trial"),
      rows,
      columns,
      alarm: await storage.getAlarm(),
      unknown: state.settlementError,
      hold: state.budgetReservation,
      turns: state.turns, active: state.turnID, queued: state.queue?.length,
      error: state.lifecycleJobError,
      forcedQueueClock: path === "/drive",
    })
  }
}

export default {
  fetch(request: Request, env: { TRIAL: DurableObjectNamespace<Trial> }) {
    return env.TRIAL.getByName(new URL(request.url).hostname).fetch(request)
  },
}
