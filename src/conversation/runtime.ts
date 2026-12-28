import { opencodeViaControl } from "../opencode-proxy"
import type { ContainerPort } from "../opencode"
import { logEvent } from "../log"
import { traceId, withSpan } from "../telemetry"
import { emitConversationTelemetry, type ConversationTelemetrySink } from "./telemetry"
import { conversationRuntimeBackend as backend } from "../blood/api-conversation-runtime"
import type {
  ConversationRuntimeStartFailurePlanJson,
  ConversationRuntimeStartSuccessPlanJson,
  ConversationRuntimeStatePlanJson,
} from "../blood/api-conversation-runtime"

type RuntimeContainer = NonNullable<DurableObjectState["container"]>

const RUNTIME = backend.conversationRuntimeConstants({})

function networkFetchInit(original: Request, fields: string[]): RequestInit {
  const init: RequestInit = {}
  for (const field of fields) {
    switch (field) {
      case "method": init.method = original.method; break
      case "headers": init.headers = original.headers; break
      case "body": init.body = original.body; break
      case "signal": init.signal = original.signal; break
      case "redirect": init.redirect = original.redirect; break
    }
  }
  return init
}

export interface ConversationRuntimePorts {
  conversationID?: string
  telemetry?: ConversationTelemetrySink
  network: {
    transport(): ((port: number) => ContainerPort) | undefined
    containerURL(): string | undefined
  }
  binding: {
    get(): RuntimeContainer | undefined
  }
  startup: {
    start(): Promise<boolean>
    prepareImage(container: RuntimeContainer): Promise<void>
    options(container: RuntimeContainer): ContainerStartupOptions | Promise<ContainerStartupOptions>
  }
  snapshots: {
    snapshotHandle(): Promise<ContainerSnapshot | undefined>
    clearSnapshot(): Promise<boolean>
  }
  authorization: { controlToken(): Promise<string> }
  lifecycle?: { beforeStop(): void }
  observations: { snapshotStale(): void; count(name: string): void }
}

/** Owns runtime ports and process-local readiness/startup cache. */
export class ConversationRuntime {
  private readyValue = false
  private apiPortValue?: ContainerPort
  private generationValue?: string
  private eventPersistenceValue?: boolean
  private eventPersistenceGenerationValue?: string
  private startModeValue: "image" | "snapshot" | "none" = "none"
  private inactivitySetValue = false
  private imageVariantValue?: "base" | "evented"
  private readying?: Promise<ContainerPort>
  private stopConfirmedValue = false

  constructor(private readonly ports: ConversationRuntimePorts) {}

  get ready(): boolean { return this.readyValue }
  get apiPort(): ContainerPort | undefined { return this.apiPortValue }
  get generation(): string | undefined { return this.generationValue }
  get eventPersistence(): boolean | undefined { return this.eventPersistenceValue }
  get eventPersistenceGeneration(): string | undefined { return this.eventPersistenceGenerationValue }
  get startMode(): "image" | "snapshot" | "none" { return this.startModeValue }
  get inactivitySet(): boolean { return this.inactivitySetValue }
  get imageVariant(): "base" | "evented" | undefined { return this.imageVariantValue }
  get confirmedStopped(): boolean {
    const container = this.ports.binding.get()
    return backend.conversationRuntimeConfirmedStopped({
      containerPresent: Boolean(container),
      runningFalse: container ? container.running === false : false,
      stopConfirmed: this.stopConfirmedValue,
    })
  }

  bindImage(variant: "base" | "evented" | undefined): void {
    this.imageVariantValue = variant
  }

  recordGeneration(generation: string): void {
    this.generationValue = generation
  }

  recordProof(generation: string, eventPersistence: boolean): void {
    const state = backend.conversationRuntimeRecordProof({ generation, eventPersistence })
    this.generationValue = state.generation
    this.eventPersistenceValue = state.eventPersistence
    this.eventPersistenceGenerationValue = state.eventPersistenceGeneration
  }

  markVerified(port: ContainerPort, generation: string, eventPersistence: boolean): void {
    const state = backend.conversationRuntimeMarkVerified({ generation, eventPersistence })
    this.stopConfirmedValue = state.stopConfirmed
    this.generationValue = state.generation
    this.eventPersistenceValue = state.eventPersistence
    this.eventPersistenceGenerationValue = state.eventPersistenceGeneration
    this.apiPortValue = port
    this.readyValue = state.ready
  }

  pauseServer(): void {
    this.applyStatePlan(backend.conversationRuntimeStatePlan({ action: "pause" }))
  }

  invalidate(): void {
    this.applyStatePlan(backend.conversationRuntimeStatePlan({ action: "invalidate" }))
  }

  resetAfterStop(): void {
    this.applyStatePlan(backend.conversationRuntimeStatePlan({ action: "reset" }))
  }

  private applyStatePlan(plan: ConversationRuntimeStatePlanJson): void {
    this.readyValue = plan.ready
    if (plan.clearApiPort) this.apiPortValue = undefined
    if (plan.clearGeneration) this.generationValue = undefined
    if (plan.clearEventPersistence) this.eventPersistenceValue = undefined
    if (plan.clearEventPersistenceGeneration) this.eventPersistenceGenerationValue = undefined
    if (plan.clearInactivity) this.inactivitySetValue = false
  }

  /** Stop only when the binding confirms destruction; failed stops retain ownership. */
  async stop(): Promise<boolean> {
    const container = this.ports.binding.get()
    const decision = backend.conversationRuntimeStopDecision({
      containerPresent: Boolean(container),
      runningIsFalse: container ? container.running === false : false,
    })
    if (decision.action === "reset") {
      if (decision.resetAfterStop) this.resetAfterStop()
      return true
    }
    const startedAt = Date.now()
    const generation = this.generationValue
    return withSpan("container.stop", async (span) => {
      if (decision.callBeforeStop) this.ports.lifecycle?.beforeStop()
      if (decision.destroy && container) {
        try {
          await container.destroy()
        } catch {
          const failure = backend.conversationRuntimeStopFailurePlan({})
          this.ports.observations.count(failure.observation)
          span.setAttribute(failure.spanAttribute, failure.spanValue)
          this.emitLifecycle({
            event: "container.stop.failed",
            runtimeGeneration: generation,
            result: failure.result,
            durationMs: Date.now() - startedAt,
            ...(failure.reasonCodePresent ? { reasonCode: failure.reasonCode } : {}),
          })
          return false
        }
      }
      const success = backend.conversationRuntimeStopSuccessPlan({})
      this.stopConfirmedValue = success.confirmStopped
      if (success.resetAfterStop) this.resetAfterStop()
      const durationMs = Date.now() - startedAt
      span.setAttribute(success.spanAttribute, success.spanValue)
      this.ports.observations.count(success.observation)
      this.emitLifecycle({
        event: "container.stopped",
        runtimeGeneration: generation,
        result: success.result,
        durationMs,
        ...(success.reasonCodePresent ? { reasonCode: success.reasonCode } : {}),
      })
      return true
    })
  }

  ensureReady(load: () => Promise<ContainerPort>): Promise<ContainerPort> {
    if (!this.readying) {
      this.readying = load().finally(() => {
        this.readying = undefined
      })
    }
    return this.readying
  }

  applyInactivity(container: RuntimeContainer): void {
    const plan = backend.conversationRuntimeInactivityPlan({ inactivitySet: this.inactivitySetValue })
    if (!plan.apply) return
    this.inactivitySetValue = true
    void container.setInactivityTimeout(plan.timeoutMs).catch(() => {})
  }

  async startBoundContainer(container: RuntimeContainer): Promise<boolean> {
    const startedAt = Date.now()
    try {
      return await withSpan("container.start", async (span) => {
        await this.ports.startup.prepareImage(container)
        const [initial, snapshot] = await Promise.all([this.ports.startup.options(container), this.ports.snapshots.snapshotHandle()])
        let options = initial
        const plan = backend.conversationRuntimeStartPlan({ hasSnapshot: Boolean(snapshot) })
        if (snapshot && plan.trySnapshot) {
          try {
            const snapshotOptions = {
              ...options,
              ...(plan.snapshotOptions.clearImage ? { image: undefined } : {}),
              [plan.snapshotOptions.snapshotField]: snapshot,
            } as ContainerStartupOptions
            container.start(snapshotOptions)
            const success = backend.conversationRuntimeStartSuccessPlan({ mode: "snapshot" })
            this.applyStartSuccess(success, container, span, startedAt)
            return success.returnValue
          } catch {
            const stale = plan.snapshotStale
            this.ports.observations.snapshotStale()
            span.setAttribute(stale.spanAttribute, stale.spanValue)
            if (stale.clearSnapshot) await this.ports.snapshots.clearSnapshot()
            if (stale.reloadOptions) options = await this.ports.startup.options(container)
          }
        }
        container.start(options)
        const success = backend.conversationRuntimeStartSuccessPlan({ mode: "image" })
        this.applyStartSuccess(success, container, span, startedAt)
        return success.returnValue
      })
    } catch (error) {
      const failure = backend.conversationRuntimeStartFailurePlan({})
      this.ports.observations.count(failure.observation)
      this.emitStartFailure(failure, startedAt)
      throw error
    }
  }

  private applyStartSuccess(
    plan: ConversationRuntimeStartSuccessPlanJson,
    container: RuntimeContainer,
    span: Span,
    startedAt: number,
  ): void {
    this.stopConfirmedValue = plan.stopConfirmed
    this.startModeValue = plan.startMode
    if (plan.applyInactivity) this.applyInactivity(container)
    for (const attribute of plan.spanAttributes) span.setAttribute(attribute.key, attribute.value)
    for (const event of plan.logEvents) logEvent(event)
    for (const observation of plan.preObservations) this.ports.observations.count(observation)
    this.recordStarted(plan.startedObservation, plan.lifecycle, startedAt)
  }

  private recordStarted(
    observation: string,
    lifecycle: ConversationRuntimeStartSuccessPlanJson["lifecycle"],
    startedAt: number,
  ): void {
    const durationMs = Date.now() - startedAt
    this.ports.observations.count(observation)
    this.emitLifecycle({
      event: "container.started",
      runtimeGeneration: this.generationValue,
      result: lifecycle.result,
      durationMs,
      ...(lifecycle.reasonCodePresent ? { reasonCode: lifecycle.reasonCode } : {}),
    })
  }

  private emitStartFailure(plan: ConversationRuntimeStartFailurePlanJson, startedAt: number): void {
    this.emitLifecycle({
      event: "container.start.failed",
      runtimeGeneration: this.generationValue,
      result: plan.lifecycle.result,
      durationMs: Date.now() - startedAt,
      ...(plan.lifecycle.reasonCodePresent ? { reasonCode: plan.lifecycle.reasonCode } : {}),
    })
  }

  private emitLifecycle(input: Parameters<typeof emitConversationTelemetry>[0]): void {
    emitConversationTelemetry({ ...input, conversationID: this.ports.conversationID }, this.ports.telemetry, traceId)
  }

  async port(number: number): Promise<ContainerPort> {
    const mode = backend.conversationRuntimePortMode({ number })
    if (mode.requiresTransportCheck) {
      const transport = this.ports.network.transport()
      const plan = backend.conversationRuntimePortPlan({ number, hasTransport: Boolean(transport) })
      if (plan.mode === "opencode_control") return opencodeViaControl(await this.controlPort())
      return this.rawPort(plan.port)
    }
    const plan = backend.conversationRuntimePortPlan({ number, hasTransport: false })
    const base = await this.rawPort(plan.port)
    if (!plan.authorize) return base
    const token = await this.ports.authorization.controlToken()
    return this.authorizedControlPort(base, token)
  }

  /** Passive access only: callers must hold a warm runtime borrow and cached token. */
  warmControlPort(token: string): ContainerPort {
    const gate = backend.conversationRuntimeWarmTokenGate({ token })
    if (!gate.ok) throw new Error(gate.error)
    let base = this.networkPort(RUNTIME.controlPort)
    if (!base) {
      const container = this.ports.binding.get()
      const containerGate = backend.conversationRuntimeWarmContainerGate({
        containerPresent: Boolean(container),
        containerRunning: container?.running === true,
      })
      if (!containerGate.ok || !container) throw new Error(containerGate.error)
      base = container.getTcpPort(containerGate.port)
    }
    return this.authorizedControlPort(base, token)
  }

  private authorizedControlPort(base: ContainerPort, token: string): ContainerPort {
    const header = backend.conversationRuntimeAuthorizationHeader({ token })
    return {
      fetch: (input, init) => {
        const request = new Request(input, init)
        request.headers.set(header.name, header.value)
        return base.fetch(request)
      },
    }
  }

  private controlPort(): Promise<ContainerPort> {
    return this.port(RUNTIME.controlPort)
  }

  private networkPort(number: number): ContainerPort | undefined {
    const transport = this.ports.network.transport()
    let containerURL: string | undefined
    if (!transport) containerURL = this.ports.network.containerURL()
    const plan = backend.conversationRuntimeNetworkPlan({
      hasTransport: Boolean(transport),
      containerURL: containerURL ?? "",
      port: number,
    })
    if (plan.kind === "transport") return transport ? transport(plan.port) : undefined
    if (plan.kind !== "container_url" || !containerURL) return undefined
    const host = new URL(containerURL).hostname
    return {
      fetch: (input, init) => {
        const original = input instanceof Request ? input : new Request(input, init)
        const url = new URL(original.url)
        if (plan.rewriteHost) url.hostname = host
        if (plan.rewritePort) url.port = String(plan.port)
        return fetch(url.toString(), networkFetchInit(original, plan.fetchInitFields))
      },
    }
  }

  private async rawPort(number: number): Promise<ContainerPort> {
    const network = this.networkPort(number)
    if (network) return network
    const container = this.ports.binding.get()
    const entry = backend.conversationRuntimeRawPortEntry({
      containerPresent: Boolean(container),
      containerRunning: container ? Boolean(container.running) : false,
    })
    if (!entry.ok) throw new Error(entry.error)
    if (!container) throw new Error(entry.error)
    const usedSnapshot = entry.startContainer ? await this.ports.startup.start() : false
    const port = container.getTcpPort(number)
    const readiness = backend.conversationRuntimeReadyPlan({ usedSnapshot })
    const ready = async (limit: number): Promise<boolean> => {
      for (let attempt = 0; attempt < limit; attempt++) {
        try {
          const response = await port.fetch(readiness.url, {
            signal: AbortSignal.timeout(readiness.timeoutMs),
          })
          if (response.ok) return true
        } catch {
          // A new process may need time before its local endpoint accepts traffic.
        }
        await new Promise((resolve) => setTimeout(resolve, readiness.delayMs))
      }
      return false
    }
    if (await ready(readiness.attempts)) return port
    if (readiness.snapshotFallback && await this.retrySnapshotPort(ready, readiness.fallbackAttempts)) return port
    throw new Error(backend.conversationRuntimeNotReadyError({ number }))
  }

  private async retrySnapshotPort(
    ready: (limit: number) => Promise<boolean>,
    fallbackAttempts: number,
  ): Promise<boolean> {
    const fallback = backend.conversationRuntimeSnapshotFallbackPlan({})
    this.ports.observations.snapshotStale()
    if (fallback.clearSnapshot) await this.ports.snapshots.clearSnapshot()
    if (fallback.stop && !(await this.stop())) throw new Error(fallback.stopUnconfirmedError)
    if (fallback.startupStart) await this.ports.startup.start()
    return ready(fallbackAttempts)
  }
}
