import type { ContainerPort } from "../opencode"
import { runtimeAccessBackend as backend } from "../blood/api-runtime-access"
import { RuntimeUseGate } from "./runtime-gate"

export interface RuntimeIdentity {
  port?: ContainerPort
  generation?: string
  ready: boolean
  running: boolean
}

export interface ConversationRuntimeAccessOptions {
  assertAvailable?(): Promise<void>
  assertWarm?(): Promise<void>
  prepareOwned(): Promise<ContainerPort>
  identity(): RuntimeIdentity
  onUseComplete?(): Promise<void> | void
}

function warmGate(identity: RuntimeIdentity) {
  return backend.runtimeAccessWarmGate({
    ready: Boolean(identity.ready),
    running: Boolean(identity.running),
    portPresent: Boolean(identity.port),
    generationPresent: Boolean(identity.generation),
  })
}

/** Serializes preparation and destructive transitions against active runtime use. */
export class ConversationRuntimeAccess {
  private readonly gate = new RuntimeUseGate()
  private preparing?: Promise<ContainerPort>
  private demandEpoch = 0

  constructor(private readonly options: ConversationRuntimeAccessOptions) {}

  get activeUses(): number { return this.gate.activeUses }
  get exclusivePending(): number { return this.gate.exclusivePending }
  /** Counts user demand at request time, including calls waiting for preparation. */
  get activityEpoch(): number { return this.demandEpoch }
  /** Whether a runtime can be borrowed without preparing one. */
  get warm(): boolean {
    return warmGate(this.options.identity()).ok
  }

  prepare(): Promise<ContainerPort> {
    if (!this.preparing) {
      this.preparing = this.gate.exclusive(async () => { await this.options.assertAvailable?.(); return this.options.prepareOwned() }).finally(() => {
        this.preparing = undefined
      })
    }
    return this.preparing
  }

  /** Run a read/use operation only while its prepared port is still current. */
  async useReady<T>(operation: (port: ContainerPort) => Promise<T>): Promise<T> {
    // Demand must fence idle decisions synchronously, before prepare or gate waits.
    this.demandEpoch++

    for (;;) {
      await this.prepare()
      const captured = this.options.identity()
      const port = captured.port
      let invoked = false
      let result: { matched: false } | { matched: true; value: T }
      try {
        result = await this.gate.use(async () => {
          await this.options.assertAvailable?.()
          const current = this.options.identity()
          const matched = backend.runtimeAccessReadyMatch({
            capturedReady: Boolean(captured.ready),
            capturedRunning: Boolean(captured.running),
            capturedPortPresent: Boolean(port),
            currentReady: current.ready === true,
            currentRunning: current.running === true,
            samePort: current.port === port,
            capturedGenerationPresent: captured.generation !== undefined,
            capturedGeneration: captured.generation ?? "",
            currentGenerationPresent: current.generation !== undefined,
            currentGeneration: current.generation ?? "",
          })
          if (!matched || !port) return { matched: false as const }

          invoked = true
          return { matched: true as const, value: await operation(port) }
        })
      } finally {
        // Completion hooks may do checkpoint work, so run them after releasing
        // the runtime resource gate.
        if (invoked) await this.options.onUseComplete?.()
      }

      if (!result.matched) continue
      return result.value
    }
  }

  /** Borrow an already warm runtime without preparing, touching activity, or extending idle time. */
  async useWarm<T>(operation: (port: ContainerPort) => Promise<T>): Promise<T> {
    return this.gate.use(async () => {
      await this.options.assertAvailable?.()
      const identity = this.options.identity()
      const gate = warmGate(identity)
      const port = identity.port
      if (!gate.ok || !port) throw new Error(gate.error)
      await this.options.assertWarm?.()
      return operation(port)
    })
  }

  /** Exclusive runtime transition. Do not call prepare/useReady from inside it. */
  exclusive<T>(operation: () => T | Promise<T>): Promise<T> {
    return this.gate.exclusive(operation)
  }
}
