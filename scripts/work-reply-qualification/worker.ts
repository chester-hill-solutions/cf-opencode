import app from "../../src/index"
import { Conversation } from "../../src/conversation"
import type { Env } from "../../src/env"
import { readBoundedJsonResponse } from "../../src/http-json"
import { ConversationStore } from "../../src/state"
import { WORK_REPLY_QUALIFICATION_KEY, WORK_REPLY_QUALIFICATION_ORIGIN, WORK_REPLY_QUALIFICATION_PATH, qualificationAction } from "./route"

export { Settings } from "../../src/settings-do"

const INTERNAL_ORIGIN = "https://work-reply-qualification-internal"
const TURN_ID = /^turn_[0-9a-f-]{36}$/
const RETAINED_EVENTS = 200

function failure(error: string, status: number): Response {
  return Response.json({ error }, { status, headers: { "cache-control": "no-store" } })
}

async function input(request: Request): Promise<Record<string, unknown> | undefined> {
  try {
    const value = await readBoundedJsonResponse(new Response(request.body), 1024, 5_000)
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    return undefined
  }
}

/** Dedicated staging export. The production entrypoint does not import it. */
export class WorkReplyQualificationConversation extends Conversation {
  private readonly qualificationStore = new ConversationStore(this.ctx.storage)
  private readonly bootID = crypto.randomUUID()

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.origin !== INTERNAL_ORIGIN) return super.fetch(request)
    if (request.method !== "POST" || this.ctx.id.name !== WORK_REPLY_QUALIFICATION_KEY) return failure("not found", 404)
    const body = await input(request)
    if (!body || typeof body.turnID !== "string" || !TURN_ID.test(body.turnID)) return failure("exact turnID required", 400)

    const turnID = body.turnID
    if (url.pathname === "/inspect") return this.inspect(turnID)
    return this.ctx.blockConcurrencyWhile(() => this.applyFixture(url.pathname, turnID, body))
  }

  private async liveApproval(turnID: string) {
    const state = await this.qualificationStore.get()
    const sessionID = state.sessionID
    if (state.phase !== "running" || state.turnID !== turnID || !sessionID || !state.budgetReservation?.dispatched) return
    const pendingApprovals = Object.values(state.pending).filter((session) => session === sessionID).length
    if (!pendingApprovals || !this.ctx.container?.running) return
    return { sessionID, pendingApprovals }
  }

  private async activeTurn(turnID: string) {
    const approval = await this.liveApproval(turnID)
    if (!approval) return
    const events = (await this.qualificationStore.eventsAfter(0)).reverse()
    const cursor = events[0]?.seq
    const reply = events.find(({ event }) => event.turnID === turnID && event.type === "assistant")?.event
    if (cursor && reply?.type === "assistant" && reply.text) return { ...approval, cursor, reply }
  }

  private async inspect(turnID: string): Promise<Response> {
    const active = await this.activeTurn(turnID)
    if (!active) return failure("qualification turn must have a live reply and pending approval", 409)
    const { sessionID, pendingApprovals, cursor } = active
    return Response.json({ bootID: this.bootID, turnID, sessionID, cursor, pendingApprovals })
  }

  private async applyFixture(path: string, turnID: string, body: Record<string, unknown>): Promise<Response> {
    const active = await this.activeTurn(turnID)
    if (!active || body.bootID !== this.bootID || body.cursor !== active.cursor) return failure("fixture state changed; inspect again", 409)
    if (path === "/restart") this.ctx.abort("Work reply qualification restart")
    if (path !== "/expire") return failure("not found", 404)

    // Only the subscriber's replay log changes here. No prompts or tools run.
    for (let index = 0; index < RETAINED_EVENTS; index++) {
      await this.qualificationStore.appendEvent({ type: "steered", turnID, sessionID: active.sessionID })
    }
    const cursor = await this.qualificationStore.appendEvent(active.reply)
    const oldest = await this.qualificationStore.oldestSeq()
    if (oldest === undefined || oldest <= active.cursor + 1) return failure("cursor did not expire", 503)
    return Response.json({ bootID: this.bootID, turnID, previousCursor: active.cursor, oldest, cursor })
  }
}

type QualificationEnv = Omit<Env, "CONVERSATION"> & {
  WORK_REPLY_FIXTURE: DurableObjectNamespace<Conversation>
  WORK_REPLY_FIXTURE_TOKEN?: string
}

export default {
  async fetch(request: Request, env: QualificationEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    const { WORK_REPLY_FIXTURE, WORK_REPLY_FIXTURE_TOKEN, ...runtimeEnv } = env
    if (url.origin !== WORK_REPLY_QUALIFICATION_ORIGIN || !WORK_REPLY_FIXTURE) return failure("not found", 404)
    if (!url.pathname.startsWith(WORK_REPLY_QUALIFICATION_PATH)) {
      return app.fetch(request, { ...runtimeEnv, CONVERSATION: WORK_REPLY_FIXTURE }, ctx)
    }
    const action = qualificationAction(request, WORK_REPLY_FIXTURE_TOKEN, runtimeEnv.OPERATOR_TOKEN)
    if (!action) return failure("not found", 404)

    const fixture = WORK_REPLY_FIXTURE.getByName(WORK_REPLY_QUALIFICATION_KEY)
    return fixture.fetch(`${INTERNAL_ORIGIN}/${action}`, { method: "POST", body: request.body })
  },
}
