import { createHash } from "node:crypto"
import type { FakeConversation, FakeDeployment, FakeTurn } from "./fake-deployment"

const json = (body: unknown, status = 200) => Response.json(body, { status })
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")

interface IdempotencyRecord { digest: string; turn: FakeTurn }
interface PendingQuestion { id: string; kind: string; turnID: string; answered: boolean }

export class FakeG1CBackend {
  readonly idempotency = new Map<string, IdempotencyRecord>()
  readonly pending = new Map<string, PendingQuestion>()
  private counter = 0

  constructor(private readonly deployment: FakeDeployment) {}

  private newTurn(conversation: FakeConversation, state: string, active: boolean): FakeTurn {
    this.counter += 1
    const now = Date.now()
    const runtime = { startedAt: now, sessionID: conversation.sessionID ?? "ses-" + conversation.agentID,
      runtimeGeneration: "gen-" + conversation.agentID + "-1" }
    return {
      id: "turn_g1c_" + this.counter, state, acceptedAt: now, ...(active ? runtime : {}),
      recovery: { available: false, fromTurnID: null, restored: false },
      accounting: { state: active ? "held" : "unknown" },
      cancellation: { requested: false, observedStop: false, settled: false },
      configuration: { settingsVersion: 1, fingerprint: null },
    }
  }

  private sseResponse(lastEventId: string | null): Response {
    const encoder = new TextEncoder()
    const cursor = Number(lastEventId ?? "0") || 0
    const frames = cursor === 1
      ? ['id: 2\nevent: turn\ndata: {"seq":2,"status":"completed"}\n\n']
      : ['id: 1\nevent: turn\ndata: {"seq":1,"status":"running"}\n\n']
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame))
        controller.close()
      },
    })
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  }

  private authorize(request: Request, convKey: string): Response | undefined {
    const auth = this.deployment.auth(request)
    if (auth.kind === "denied") return auth.response
    if (auth.kind === "operator") return json({ error: "operator token not allowed", code: "operator_token_not_allowed" }, 403)
    return this.deployment.conversationAuth(auth.key, convKey)
  }

  async route(request: Request, _url: URL, convKey: string, suffix: string[]): Promise<Response | undefined> {
    const denied = this.authorize(request, convKey)
    if (denied) return denied
    const conversation = this.deployment.ensureConversation(convKey)
    return this.routeSuffix(request, convKey, suffix, conversation)
  }

  private async routeSuffix(request: Request, convKey: string, suffix: string[], conversation: FakeConversation): Promise<Response | undefined> {
    if (request.method === "GET") return this.getRoute(request, convKey, suffix, conversation)
    if (request.method === "POST") return this.postRoute(request, convKey, suffix, conversation)
    return undefined
  }

  private getRoute(request: Request, convKey: string, suffix: string[], conversation: FakeConversation): Response | undefined {
    const join = suffix.join("/")
    if (join === "events") return this.sseResponse(request.headers.get("last-event-id"))
    if (join === "questions") return this.questionsView(convKey)
    if (suffix[0] === "turns") return this.turnRead(conversation, suffix)
    return undefined
  }

  private async postRoute(request: Request, convKey: string, suffix: string[], conversation: FakeConversation): Promise<Response | undefined> {
    const join = suffix.join("/")
    if (join === "messages") return this.messageRoute(request, convKey, conversation)
    if (suffix[0] === "questions") return this.questionAnswer(request, convKey, suffix)
    if (suffix[0] === "turns" && suffix[2] === "cancel") return this.cancelTurn(conversation, suffix)
    return undefined
  }

  private questionsView(convKey: string): Response {
    const pending = this.pending.get(convKey)
    if (!pending || pending.answered) return json({ questions: [] })
    return json({ questions: [{ id: pending.id, kind: pending.kind, turnID: pending.turnID, choices: ["once", "reject"] }] })
  }

  private turnRead(conversation: FakeConversation, suffix: string[]): Response | undefined {
    if (suffix.length === 1) return json(this.deployment.turnList(conversation))
    if (suffix[2] === "reply") return json({ reply: "", available: false, replay: "none" })
    if (suffix.length !== 2) return undefined
    const turnID = decodeURIComponent(suffix[1] ?? "")
    const turn = conversation.turns.find(item => item.id === turnID)
    if (!turn) return json({ error: "unknown_turn" }, 404)
    if (turn.cancellation.requested && !turn.cancellation.observedStop && !turn.cancellation.settled) {
      turn.cancellation = { ...turn.cancellation, observedStop: true }
    }
    return json({ turn: this.deployment.turnView(turn) })
  }

  private questionAnswer(request: Request, convKey: string, suffix: string[]): Promise<Response> | Response {
    if (suffix.length !== 2) return json({ error: "not found" }, 404)
    return request.json().then(body => this.answerDecision(body, convKey, suffix[1] ?? ""))
  }

  private answerDecision(body: unknown, convKey: string, questionID: string): Response {
    const input = body as { turnID?: unknown; decision?: unknown; answer?: unknown }
    const pending = this.pending.get(convKey)
    if (!pending || questionID !== pending.id || pending.answered) {
      return json({ ok: false, code: "not_pending", error: "question is not pending" }, 409)
    }
    if (typeof input.turnID === "string" && input.turnID !== pending.turnID) {
      return json({ ok: false, code: "foreign_turn", error: "turn does not own this question" }, 409)
    }
    if (input.decision === undefined && input.answer === undefined) {
      return json({ ok: false, code: "not_pending", error: "answer required" }, 400)
    }
    pending.answered = true
    return json({ ok: true })
  }

  private cancelTurn(conversation: FakeConversation, suffix: string[]): Response {
    const turnID = decodeURIComponent(suffix[1] ?? "")
    const turn = conversation.turns.find(item => item.id === turnID)
    if (!turn) return json({ ok: false, code: "unknown_turn" }, 404)
    if (turn.state === "queued") return this.cancelQueued(conversation, turnID)
    turn.cancellation = { requested: true, observedStop: false, settled: false }
    return json({ ok: true, cancellation: {
      requested: true, queuedCleared: false, observedStop: false, settled: false,
    } }, 202)
  }

  private cancelQueued(conversation: FakeConversation, turnID: string): Response {
    const queued = conversation.turns.find(item => item.id === turnID)
    if (queued) {
      queued.state = "cancelled"
      queued.finishedAt = Date.now()
      queued.cancellation = { requested: true, observedStop: false, settled: true }
    }
    conversation.queueDepth = Math.max(0, conversation.queueDepth - 1)
    if (!conversation.activeTurnID && conversation.queueDepth === 0) conversation.phase = "idle"
    return json({ ok: true, cancellation: {
      requested: true, queuedCleared: true, observedStop: false, settled: true,
    } }, 202)
  }

  private messageInput(raw: unknown): { text: string; delivery: string; idem: string | undefined; digest: string } {
    const input = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {}
    const text = typeof input.text === "string" ? input.text : ""
    const delivery = typeof input.delivery === "string" ? input.delivery : "queue"
    const idem = typeof input.idempotencyKey === "string" ? input.idempotencyKey : undefined
    return { text, delivery, idem, digest: sha256(text + "|" + delivery) }
  }

  private async messageRoute(request: Request, convKey: string, conversation: FakeConversation): Promise<Response> {
    const input = this.messageInput(await request.json().catch(() => ({})))
    const idemKey = input.idem === undefined ? undefined : convKey + "|" + input.idem
    const existing = idemKey === undefined ? undefined : this.idempotency.get(idemKey)
    if (existing) return this.replayResponse(existing, input.digest, input.delivery, conversation)
    if (input.delivery === "steer" || input.delivery === "interrupt") return this.controlResponse(input.delivery, conversation)
    if (conversation.activeTurnID && input.delivery === "queue") {
      return this.queueTurn({ conversation, delivery: input.delivery, idemKey, digest: input.digest })
    }
    return this.startTurn({ conversation, convKey, idemKey, digest: input.digest })
  }

  private replayResponse(existing: IdempotencyRecord, digest: string, delivery: string, conversation: FakeConversation): Response {
    if (existing.digest !== digest) {
      return json({ ok: false, code: "idempotency_conflict", error: "idempotency key reused with different request" }, 409)
    }
    return json({ ok: true, replayed: true, delivery, sessionID: conversation.sessionID,
      turn: this.deployment.turnView(existing.turn) })
  }

  private controlResponse(delivery: string, conversation: FakeConversation): Response {
    const active = conversation.activeTurnID ? conversation.turns.find(item => item.id === conversation.activeTurnID) : undefined
    if (!active) return json({ ok: false, code: "no_active_turn", error: "no active turn to control" }, 409)
    if (delivery === "steer") return json({ ok: true, status: 200, delivery, outcome: "acknowledged" })
    active.cancellation = { requested: true, observedStop: false, settled: false }
    const followUp = this.newTurn(conversation, "queued", false)
    conversation.turns.push(followUp)
    conversation.queueDepth += 1
    conversation.phase = "queued"
    return json({
      ok: true, status: 200, delivery, outcome: "acknowledged",
      stopRequested: true, observedStop: null, settled: false, turnID: active.id,
      queue: { id: "q-" + followUp.id, position: 1, depth: conversation.queueDepth },
    })
  }

  private queueTurn(input: { conversation: FakeConversation; delivery: string; idemKey?: string; digest: string }): Response {
    const { conversation, delivery, idemKey, digest } = input
    const queued = this.newTurn(conversation, "queued", false)
    conversation.turns.push(queued)
    conversation.queueDepth += 1
    conversation.phase = "queued"
    if (idemKey !== undefined) this.idempotency.set(idemKey, { digest, turn: queued })
    return json({
      ok: true, replayed: false, queued: true, delivery,
      queue: { position: 1, depth: conversation.queueDepth, limit: 8 },
      turn: this.deployment.turnView(queued),
    }, 202)
  }

  private startTurn(input: { conversation: FakeConversation; convKey: string; idemKey?: string; digest: string }): Response {
    const { conversation, convKey, idemKey, digest } = input
    const turn = this.newTurn(conversation, "running", true)
    conversation.turns.push(turn)
    conversation.activeTurnID = turn.id
    conversation.phase = "running"
    conversation.sessionID = conversation.sessionID ?? "ses-" + conversation.agentID
    this.deployment.db.leases = this.deployment.db.leases.filter(lease => lease.lease_id !== "fake-" + convKey)
    this.deployment.db.leases.push({
      lease_id: "fake-" + convKey, tenant_id: conversation.tenantID, agent_id: conversation.agentID,
      acquired_at: Date.now(), renewed_at: Date.now(), expires_at: Date.now() + 600_000, metered_until: Date.now(),
    })
    this.pending.set(convKey, { id: "q-g1c-" + this.counter, kind: "permission", turnID: turn.id, answered: false })
    if (idemKey !== undefined) this.idempotency.set(idemKey, { digest, turn })
    return json({ ok: true, replayed: false, sessionID: conversation.sessionID,
      turn: this.deployment.turnView(turn) })
  }
}
