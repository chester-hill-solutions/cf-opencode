import type { FakeDeployment } from "./fake-deployment"

export interface FakeCheckpoint { id: string; key: string; bytes: number; createdAt: number }
interface FakeLifecycleState {
  generation: number; startMode: "image" | "snapshot" | "none"; snapshot: boolean
  containerRunning: boolean; restored: boolean; missingCheckpoint: boolean; renewals: number
}
const json = (body: unknown, status = 200) => Response.json(body, { status })

export class FakeLifecycleBackend {
  readonly states = new Map<string, FakeLifecycleState>()
  private seq = 0

  constructor(
    private readonly deployment: FakeDeployment,
    private readonly r2: Map<string, string>,
    private readonly checkpoints: Map<string, FakeCheckpoint[]>,
  ) {}

  for(convKey: string): FakeLifecycleState {
    const existing = this.states.get(convKey)
    if (existing) return existing
    const state: FakeLifecycleState = {
      generation: 1, startMode: "image", snapshot: false, containerRunning: false,
      restored: false, missingCheckpoint: false, renewals: 0,
    }
    this.states.set(convKey, state)
    return state
  }

  activeLeaseFor(convKey: string): boolean {
    return this.deployment.db.activeLeases().some(lease => lease.lease_id === "fake-" + convKey)
  }

  debugView(convKey: string): Record<string, unknown> {
    const conversation = this.deployment.ensureConversation(convKey)
    const state = this.for(convKey)
    return {
      runtimeGeneration: "gen-" + conversation.agentID + "-" + state.generation,
      startMode: state.startMode, snapshot: state.snapshot,
      containerRunning: state.containerRunning || this.activeLeaseFor(convKey),
      streamState: conversation.activeTurnID ? "running" : "idle",
      sessionID: conversation.sessionID, restored: state.restored,
      checkpointAt: conversation.checkpointAt,
    }
  }

  checkpoint(convKey: string): void {
    const conversation = this.deployment.ensureConversation(convKey)
    this.seq += 1
    const key = "workspaces/" + convKey + "/recycle-" + this.seq + ".tar.gz"
    const createdAt = Date.now()
    this.r2.set(key, "enc:" + Buffer.from("lifecycle-checkpoint").reverse().toString("base64"))
    const list = this.checkpoints.get(convKey) ?? []
    list.push({ id: "ckpt-" + this.seq, key, bytes: 32, createdAt })
    this.checkpoints.set(convKey, list)
    conversation.checkpointAt = createdAt
  }

  async idleClose(convKey: string): Promise<void> {
    const conversation = this.deployment.ensureConversation(convKey)
    const state = this.for(convKey)
    this.checkpoint(convKey)
    this.deployment.db.leases = this.deployment.db.leases.filter(lease => lease.lease_id !== "fake-" + convKey)
    for (const turn of conversation.turns) {
      if (turn.state === "running" || turn.state === "accepted") {
        turn.state = "completed"; turn.finishedAt = Date.now(); turn.accounting = { state: "settled" }
      }
    }
    conversation.activeTurnID = null
    conversation.phase = "idle"
    state.containerRunning = false
    state.snapshot = true
    state.startMode = "snapshot"
    state.restored = true
  }

  async renewLease(convKey: string): Promise<void> {
    const lease = this.deployment.db.leases.find(item => item.lease_id === "fake-" + convKey)
    if (!lease) throw new Error("lease_missing")
    const now = Date.now()
    lease.renewed_at = now
    lease.expires_at = Math.max(lease.expires_at, now) + 600_000
    const state = this.for(convKey)
    state.renewals += 1
  }

  recycle(convKey: string, restart: boolean): Response {
    const conversation = this.deployment.ensureConversation(convKey)
    const state = this.for(convKey)
    if (state.missingCheckpoint) {
      return json({ ok: false, code: "checkpoint_invalid", error: "checkpoint missing; not recycling" }, 503)
    }
    this.checkpoint(convKey)
    this.deployment.db.leases = this.deployment.db.leases.filter(lease => lease.lease_id !== "fake-" + convKey)
    for (const turn of conversation.turns) {
      if (turn.state === "running" || turn.state === "accepted") {
        turn.state = "completed"; turn.finishedAt = Date.now(); turn.accounting = { state: "settled" }
      }
    }
    conversation.activeTurnID = null
    conversation.phase = "idle"
    state.generation += 1
    state.snapshot = false
    state.startMode = restart ? "image" : "none"
    state.containerRunning = restart
    state.restored = true
    state.missingCheckpoint = false
    return json({ ok: true, restarted: restart, generation: state.generation })
  }

  async invalidateSnapshot(request: Request, convKey: string): Promise<Response> {
    const state = this.for(convKey)
    const body = await request.json().catch(() => ({})) as { missingCheckpoint?: unknown }
    this.deployment.db.leases = this.deployment.db.leases.filter(lease => lease.lease_id !== "fake-" + convKey)
    state.snapshot = false
    state.containerRunning = false
    state.startMode = "image"
    state.restored = false
    state.missingCheckpoint = body.missingCheckpoint === true
    return json({ ok: true, snapshot: false })
  }

}
