import { imagesBackend as backend } from "../blood/api-images"
import { isFreshLifecycleMetadata } from "./job-state"
import { logEvent } from "../log"
import { withSpan } from "../telemetry"
import type { ConversationRuntime } from "./runtime"
import type { ConversationState } from "../state"

type RuntimeContainer = NonNullable<DurableObjectState["container"]>

/**
 * OpenCode's boot is single-threaded. On the previous `standard-1` shape
 * (0.5 vCPU) an empty runtime took ~6 s to answer `/api/info`; the same image
 * at 1 vCPU took ~2 s. OpenCode RSS at boot is ~240-280 MB, so 2 GiB leaves
 * room for LSP/plugins without paying for the 4 GiB `standard-1` reservation.
 * 8 GB disk keeps `node_modules` installs from filling the workspace.
 */
export const CONTAINER_INSTANCE = (() => {
  const instance = backend.imagesContainerInstance()
  return { vcpu: instance.vcpu, memoryMib: instance.memoryMib, diskMb: instance.diskMb } as const
})()

function imageCanaryFields(options: ConversationImagesOptions, variant: "base" | "evented" | undefined) {
  if (variant === "evented") return { canaryKey: undefined, key: undefined }
  const env = options.env()
  return { canaryKey: env.EVENTED_CANARY_KEY, key: options.key() }
}

function resolveStartPlan(plan: ReturnType<typeof backend.imagesStartPlan>) {
  if (!plan.ok) throw new Error(plan.error)
  const instance = plan.instanceKind === "container"
    ? CONTAINER_INSTANCE
    : plan.instanceKind === "standard"
      ? plan.profile
      : plan.instance
  return { plan, instance }
}

function loadVariantInput(
  options: ConversationImagesOptions,
  container: RuntimeContainer | undefined,
  stored: unknown,
) {
  const storedPresent = stored !== undefined
  const canary = storedPresent ? { canaryKey: undefined, key: undefined } : imageCanaryFields(options, options.runtime.imageVariant)
  return {
    storedPresent,
    stored,
    ...canary,
    containerRunning: container?.running,
    containerEventedImage: container?.images?.evented,
  }
}

/** Only forward image selection settings to the runtime image policy. */
export function imageSettings({ EVENTED_CANARY_KEY, EVENTED_FRESH_CONVERSATIONS, CONTAINER_INSTANCE_PROFILE }: ReturnType<ConversationImagesOptions["env"]>) {
  const settings = backend.imagesSettings({ EVENTED_CANARY_KEY, EVENTED_FRESH_CONVERSATIONS, CONTAINER_INSTANCE_PROFILE })
  return {
    EVENTED_CANARY_KEY: settings.EVENTED_CANARY_KEY,
    EVENTED_FRESH_CONVERSATIONS: settings.EVENTED_FRESH_CONVERSATIONS,
    CONTAINER_INSTANCE_PROFILE: settings.CONTAINER_INSTANCE_PROFILE,
  }
}

export interface ConversationImagesOptions {
  storage: DurableObjectStorage
  runtime: ConversationRuntime
  container(): RuntimeContainer | undefined
  key(): string | undefined
  env(): {
    EVENTED_CANARY_KEY?: string
    EVENTED_FRESH_CONVERSATIONS?: string
    CONTAINER_INSTANCE_PROFILE?: string
  }
  startupEnvironment(): Record<string, string>
  count(name: string): Promise<void>
}

/** Owns image selection, freshness guards, and the fast snapshot cache. */
export class ConversationImages {
  constructor(private readonly options: ConversationImagesOptions) {}

  startOptions(): ContainerStartupOptions {
    const images = (this.options.container() as unknown as { images?: Record<string, string> } | undefined)?.images
    const variant = this.options.runtime.imageVariant
    const gate = backend.imagesStartGate({
      images,
      imageVariant: variant,
      ...imageCanaryFields(this.options, variant),
    })
    if (!gate.ok) throw new Error(gate.error)
    const startupEnvironment = this.options.startupEnvironment()
    const profile = this.options.env().CONTAINER_INSTANCE_PROFILE
    const { plan, instance } = resolveStartPlan(backend.imagesStartPlan({
      image: gate.image,
      profilePresent: profile !== undefined,
      profile,
      hasStartupEnv: Object.keys(startupEnvironment).length > 0,
    }))
    return {
      enableInternet: true,
      image: plan.image,
      // One full vCPU: OpenCode boot is CPU-bound and 0.5 vCPU was the
      // measured cold-start bottleneck. 2 GiB is enough for the observed
      // ~240-280 MB runtime with headroom; 8 GB protects dependency installs.
      instance,
      ...(plan.includeEnv ? { env: startupEnvironment } : {}),
    } as ContainerStartupOptions
  }

  async snapshotHandle(): Promise<ContainerSnapshot | undefined> {
    const binding = await this.options.storage.get<unknown>("containerImageVariant")
    const variant = this.options.runtime.imageVariant
    const canary = imageCanaryFields(this.options, variant)
    const gate = backend.imagesSnapshotGate({
      binding,
      imageVariant: variant,
      ...canary,
    })
    if (gate.skip) return undefined
    const snapshot = await this.options.storage.get<ContainerSnapshot>("snapshot")
    const resume = backend.imagesSnapshotResume({ snapshot, key: canary.key })
    if (!resume.ok) throw new Error(resume.error)
    return snapshot
  }

  /** Only command/dedupe bookkeeping from never-started conversations is tolerated. */
  private async isFreshUnstartedConversation(container: RuntimeContainer): Promise<boolean> {
    const gate = backend.imagesFreshContainer({ running: container.running })
    if (!gate.eligible) return false
    const stored = await this.options.storage.list()
    for (const [key, value] of stored) {
      if (isFreshLifecycleMetadata(key, value)) continue
      const action = backend.imagesFreshEntryDecision({ key, value })
      if (action.action === "reject") return false
      if (action.action === "continue") continue
      const fetched = await this.options.storage.get<unknown>(key)
      const kind = action.action === "fetch_epoch" ? "epoch" : "legacy"
      const fetchedDecision = backend.imagesFreshFetchedDecision({ kind, value: fetched })
      if (!fetchedDecision.ok) return false
    }
    const value = await this.options.storage.get<unknown>("state")
    const stateDecision = backend.imagesFreshState({ statePresent: value !== undefined, state: value })
    return stateDecision.fresh
  }

  async prepareContainerImageVariant(container: RuntimeContainer): Promise<void> {
    const stored = await this.options.storage.get<unknown>("containerImageVariant")
    const storedGate = backend.imagesPrepareStored({ storedPresent: stored !== undefined, stored })
    if (!storedGate.ok) throw new Error(storedGate.error)
    if (storedGate.action === "bind_evented") {
      this.options.runtime.bindImage("evented")
      this.startOptions()
      return
    }

    const env = this.options.env()
    const selection = backend.imagesPrepareSelect({
      canaryKey: env.EVENTED_CANARY_KEY,
      key: this.options.key(),
      freshConversations: env.EVENTED_FRESH_CONVERSATIONS,
    })
    if (selection.action === "bind_base") {
      this.options.runtime.bindImage("base")
      this.startOptions()
      return
    }
    if (selection.action === "canary_evented") {
      this.options.runtime.bindImage("evented")
      this.startOptions()
      await this.assertFreshEventedCanary()
      await this.options.storage.put("containerImageVariant", "evented")
      return
    }
    const fresh = await this.isFreshUnstartedConversation(container)
    const after = backend.imagesPrepareFreshResult({ fresh })
    if (after.action === "bind_base") {
      this.options.runtime.bindImage("base")
      this.startOptions()
      return
    }
    this.options.runtime.bindImage("evented")
    this.startOptions()
    await this.options.storage.put("containerImageVariant", "evented")
  }

  private async assertFreshEventedCanary(): Promise<void> {
    const keys = await this.options.storage.list()
    for (const [key, value] of keys) {
      if (isFreshLifecycleMetadata(key, value)) continue
      const action = backend.imagesCanaryEntryDecision({ key, value })
      if (action.action === "throw") throw new Error(action.error)
      if (action.action === "continue") continue
      const fetched = await this.options.storage.get<unknown>(key)
      const kind = action.action === "fetch_epoch" ? "epoch" : "legacy"
      const fetchedDecision = backend.imagesCanaryFetchedDecision({ kind, value: fetched })
      if (!fetchedDecision.ok) throw new Error(fetchedDecision.error)
    }
    const state = await this.options.storage.get<ConversationState>("state")
    const decision = backend.imagesCanaryState({ state })
    if (!decision.ok) throw new Error(decision.error)
  }

  async loadContainerImageVariant(container?: RuntimeContainer): Promise<void> {
    const stored = await this.options.storage.get<unknown>("containerImageVariant")
    const plan = backend.imagesLoadVariant(loadVariantInput(this.options, container, stored))
    if (!plan.ok) throw new Error(plan.error)
    this.options.runtime.bindImage(plan.bind ?? undefined)
  }

  async clearSnapshot(): Promise<boolean> {
    const existing = await this.options.storage.get<ContainerSnapshot>("snapshot")
    await this.options.storage.delete("snapshot")
    return backend.imagesSnapshotClear({ existing }).cleared
  }

  async captureSnapshot(): Promise<void> {
    return withSpan("container.snapshot", async (span) => {
      try {
        const snapshot = await this.options.container()?.snapshotContainer({ name: "turn" })
        const plan = backend.imagesSnapshotCapture({ snapshot })
        if (!plan.save) return
        if (!snapshot) return
        await this.options.storage.put("snapshot", snapshot)
        if (plan.bytes !== null) span.setAttribute("snapshot.bytes", plan.bytes)
        logEvent("snapshot.saved", { bytes: plan.bytes ?? undefined })
        await this.options.count("snapshot.saved")
      } catch {
        span.setAttribute("snapshot.failed", true)
        logEvent("snapshot.failed")
        void this.options.count("snapshot.failed")
      }
    })
  }
}