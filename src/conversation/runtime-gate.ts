import { runtimeGateBackend as backend } from "../blood/api-runtime-gate"
import type { RuntimeGateTransitionJson } from "../blood/api-runtime-gate"

type Waiter = {
  kind: "use" | "exclusive"
  start: () => void
}

/**
 * Fair read/write gate for runtime operations. Uses may overlap; once a writer
 * queues, later readers wait behind it. Callers must use internal already-owned
 * methods from inside an exclusive operation instead of re-entering this gate.
 */
export class RuntimeUseGate {
  private runningUses = 0
  private runningExclusive = false
  private pendingWriters = 0
  private readonly queue: Waiter[] = []
  private epoch = 0

  get idle(): boolean {
    return !this.runningExclusive && !this.runningUses && !this.queue.length
  }

  get activeUses(): number {
    return this.runningUses
  }

  get exclusivePending(): number {
    return this.pendingWriters
  }

  get activityEpoch(): number {
    return this.epoch
  }

  async use<T>(operation: () => T | Promise<T>): Promise<T> {
    // Demand increments synchronously, including readers still waiting on a writer.
    await this.acquire("use")
    try {
      return await operation()
    } finally {
      this.release("use")
    }
  }

  async exclusive<T>(operation: () => T | Promise<T>): Promise<T> {
    await this.acquire("exclusive")
    try {
      return await operation()
    } finally {
      this.release("exclusive")
    }
  }

  private acquire(kind: Waiter["kind"]): Promise<void> {
    const plan = backend.runtimeGateAcquire(this.transitionInput(kind))
    this.apply(plan)
    if (!plan.enqueue) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.queue.push({ kind, start: resolve })
      this.admit(plan.admitted)
    })
  }

  private release(kind: Waiter["kind"]): void {
    const plan = backend.runtimeGateRelease(this.transitionInput(kind))
    this.apply(plan)
    this.admit(plan.admitted)
  }

  private transitionInput(kind: Waiter["kind"]) {
    return {
      kind,
      runningUses: this.runningUses,
      runningExclusive: this.runningExclusive,
      pendingWriters: this.pendingWriters,
      epoch: this.epoch,
      queue: this.queue.map((waiter) => waiter.kind),
    }
  }

  private apply(plan: RuntimeGateTransitionJson): void {
    this.runningUses = plan.runningUses
    this.runningExclusive = plan.runningExclusive
    this.pendingWriters = plan.pendingWriters
    this.epoch = plan.epoch
  }

  private admit(kinds: Waiter["kind"][]): void {
    for (const kind of kinds) {
      const waiter = this.queue.shift()
      if (!waiter || waiter.kind !== kind) throw new Error("runtime gate queue mismatch")
      waiter.start()
    }
  }
}
