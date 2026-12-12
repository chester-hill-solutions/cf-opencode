import { isBrokerTurn } from "../provider-channel/broker-key"
import { logEvent } from "../log"
import { withSpan } from "../telemetry"
import type { ConversationRuntime } from "./runtime"
import { LEGACY_ALARM_MIGRATION_KEY, isFreshLegacyAlarmMigration } from "./job-state"
import { STATE_METADATA_FIELDS } from "../conversation-state"
import type { ConversationState } from "../state"
import { hasBenignSlackControlHistory } from "../state"
import { isFreshTurnState } from "../turns"
import { isWorkspaceLifecycleMetadata } from "../workspace-profile"
import { parseWorkspaceRepositoryBinding } from "../workspace-repository"

type RuntimeContainer = NonNullable<DurableObjectState["container"]>

/** Fields a conversation may carry before its first turn has been dispatched. */
const FRESH_STATE_FIELDS = new Set<string>([
  "phase", "seen", "pending", "slackEngaged", "modelOverride",
  "transport", "slack", "announcedForms", "admissionID", "admissionStartedAt",
  "queue", "permissionNotifications",
  "workspaceRepository",
  "slackControlHistory",
  "turnID", "turns", "turnKeys",
  // The store stamps the record shape on every write, including the first.
  ...STATE_METADATA_FIELDS,
])

/**
 * Freshness means no history: only the admitting turn, unstarted, may be
 * recorded. Unknown fields are history, and so is a dispatched turn.
 */
function isFreshConversationState(state: object): boolean {
  const known = Object.entries(state).every(([key, field]) => field === undefined || FRESH_STATE_FIELDS.has(key))
  if (!known) return false
  return isFreshTurnState(state as Pick<ConversationState, "turnID" | "turns" | "turnKeys">)
}

/**
 * OpenCode's boot is single-threaded. On the previous `standard-1` shape
 * (0.5 vCPU) an empty runtime took ~6 s to answer `/api/info`; the same image
 * at 1 vCPU took ~2 s. OpenCode RSS at boot is ~240-280 MB, so 2 GiB leaves
 * room for LSP/plugins without paying for the 4 GiB `standard-1` reservation.
 * 8 GB disk keeps `node_modules` installs from filling the workspace.
 */
export const CONTAINER_INSTANCE = { vcpu: 1, memoryMib: 2048, diskMb: 8192 } as const

function instanceForProfile(profile: string | undefined) {
  switch (profile) {
    case undefined:
    case "":
    case "custom-1cpu-2gib":
      return CONTAINER_INSTANCE
    case "custom-1cpu-3gib":
      return { vcpu: 1, memoryMib: 3072, diskMb: 8192 }
    case "standard-1":
    case "standard-2":
      return profile
    default:
      throw new Error("unsupported container instance profile")
  }
}

/** Only forward image selection settings to the runtime image policy. */
export function imageSettings({ EVENTED_CANARY_KEY, EVENTED_FRESH_CONVERSATIONS, CONTAINER_INSTANCE_PROFILE }: ReturnType<ConversationImagesOptions["env"]>) {
  return { EVENTED_CANARY_KEY, EVENTED_FRESH_CONVERSATIONS, CONTAINER_INSTANCE_PROFILE }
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
    const eventedCanary = this.options.runtime.imageVariant === "evented" || this.isEventedCanary()
    const image = eventedCanary ? images?.evented : images?.base
    if (eventedCanary && !image) throw new Error("evented canary image is not configured")
    if (!eventedCanary && !image) throw new Error("base container image is not configured")
    const env = this.options.startupEnvironment()
    return {
      enableInternet: true,
      image,
      // One full vCPU: OpenCode boot is CPU-bound and 0.5 vCPU was the
      // measured cold-start bottleneck. 2 GiB is enough for the observed
      // ~240-280 MB runtime with headroom; 8 GB protects dependency installs.
      instance: instanceForProfile(this.options.env().CONTAINER_INSTANCE_PROFILE),
      ...(Object.keys(env).length ? { env } : {}),
    } as ContainerStartupOptions
  }

  async snapshotHandle(): Promise<ContainerSnapshot | undefined> {
    const binding = await this.options.storage.get<unknown>("containerImageVariant")
    if (binding === "evented" || this.options.runtime.imageVariant === "evented" || this.isEventedCanary()) return undefined
    const snapshot = await this.options.storage.get<ContainerSnapshot>("snapshot")
    if (snapshot && isBrokerTurn(this.options.key())) throw new Error("Isolated jobs cannot resume container snapshots")
    return snapshot
  }

  private isEventedCanary(): boolean {
    const canaryKey = this.options.env().EVENTED_CANARY_KEY?.trim()
    return Boolean(canaryKey && this.options.key() === canaryKey)
  }

  private canRouteFreshConversationsToEvented(): boolean {
    return this.options.env().EVENTED_FRESH_CONVERSATIONS === "true"
  }

  /** Only command/dedupe bookkeeping from never-started conversations is tolerated. */
  private async isFreshUnstartedConversation(container: RuntimeContainer): Promise<boolean> {
    if (container.running) return false
    const stored = await this.options.storage.list()
    for (const [key, value] of stored) {
      if (isWorkspaceLifecycleMetadata(key, value)) continue
      if (key === "state") continue
      if (key === "conversationJobEpoch") {
        const epoch = await this.options.storage.get<number>(key)
        if (!Number.isSafeInteger(epoch) || (epoch ?? 0) < 1) return false
        continue
      }
      if (key === LEGACY_ALARM_MIGRATION_KEY) {
        if (!isFreshLegacyAlarmMigration(await this.options.storage.get(key))) return false
        continue
      }
      const match = /^tombstones:(\d{4}-\d{2}-\d{2})$/.exec(key)
      if (!match) return false
      const date = match[1]!
      try {
        if (new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) !== date) return false
      } catch {
        return false
      }
    }

    const value = await this.options.storage.get<unknown>("state")
    if (value === undefined) return true
    if (!value || typeof value !== "object" || Array.isArray(value)) return false
    const state = value as Record<string, unknown>
    if (!isFreshConversationState(state)) return false
    if (state.slackControlHistory !== undefined && (!Array.isArray(state.seen) || !hasBenignSlackControlHistory(state as unknown as ConversationState))) return false
    if (state.workspaceRepository !== undefined) {
      try { if (parseWorkspaceRepositoryBinding(state.workspaceRepository).status !== "pending") return false }
      catch { return false }
    }
    if (state.phase !== undefined && state.phase !== "idle" && state.phase !== "admitting") return false
    if (state.seen !== undefined &&
      (!Array.isArray(state.seen) || !state.seen.every((id) => typeof id === "string"))) return false
    if (state.pending !== undefined &&
      (!state.pending || typeof state.pending !== "object" || Array.isArray(state.pending) ||
        Object.keys(state.pending).length !== 0)) return false
    if (state.queue !== undefined && (!Array.isArray(state.queue) || state.queue.length !== 0)) return false
    if (state.permissionNotifications !== undefined &&
      (!state.permissionNotifications || typeof state.permissionNotifications !== "object" ||
        Array.isArray(state.permissionNotifications) || Object.keys(state.permissionNotifications).length !== 0)) return false
    if (state.slackEngaged !== undefined && typeof state.slackEngaged !== "boolean") return false
    if (state.admissionID !== undefined && (typeof state.admissionID !== "string" || !state.admissionID ||
      !Number.isSafeInteger(state.admissionStartedAt) || (state.admissionStartedAt as number) <= 0)) return false
    if (state.admissionStartedAt !== undefined && (typeof state.admissionStartedAt !== "number" ||
      !Number.isSafeInteger(state.admissionStartedAt) || state.admissionStartedAt <= 0 || !state.admissionID)) return false
    if (state.modelOverride !== undefined && typeof state.modelOverride !== "string") return false
    if (state.transport !== undefined && state.transport !== "http" && state.transport !== "slack") return false
    if (state.slack !== undefined) {
      if (!state.slack || typeof state.slack !== "object" || Array.isArray(state.slack)) return false
      const target = state.slack as Record<string, unknown>
      if (Object.keys(target).some((key) => key !== "channel" && key !== "replyTs") ||
        typeof target.channel !== "string" || !target.channel ||
        (target.replyTs !== undefined && typeof target.replyTs !== "string")) return false
    }
    if (state.announcedForms !== undefined &&
      (!Array.isArray(state.announcedForms) || state.announcedForms.length !== 0)) return false
    return true
  }

  async prepareContainerImageVariant(container: RuntimeContainer): Promise<void> {
    const stored = await this.options.storage.get<unknown>("containerImageVariant")
    if (stored !== undefined) {
      if (stored !== "evented") throw new Error("unknown container image binding; refusing to fall back")
      this.options.runtime.bindImage("evented")
      this.startOptions()
      return
    }

    const explicitlySelected = this.isEventedCanary()
    if (!explicitlySelected && !this.canRouteFreshConversationsToEvented()) {
      this.options.runtime.bindImage("base")
      this.startOptions()
      return
    }
    if (!explicitlySelected && !(await this.isFreshUnstartedConversation(container))) {
      this.options.runtime.bindImage("base")
      this.startOptions()
      return
    }
    this.options.runtime.bindImage("evented")
    this.startOptions()
    if (explicitlySelected) await this.assertFreshEventedCanary()
    await this.options.storage.put("containerImageVariant", "evented")
  }

  private async assertFreshEventedCanary(): Promise<void> {
    const keys = await this.options.storage.list()
    for (const [key, value] of keys) {
      if (isWorkspaceLifecycleMetadata(key, value)) continue
      if (key === "state") continue
      if (key === "conversationJobEpoch") {
        const epoch = await this.options.storage.get<number>(key)
        if (Number.isSafeInteger(epoch) && (epoch ?? 0) > 0) continue
      }
      if (key === LEGACY_ALARM_MIGRATION_KEY &&
        isFreshLegacyAlarmMigration(await this.options.storage.get(key))) continue
      throw new Error("evented canary requires a fresh conversation with no history or holds")
    }
    const state = await this.options.storage.get<ConversationState>("state")
    if (!state) return
    if (state.slackControlHistory !== undefined && (!Array.isArray(state.seen) || !hasBenignSlackControlHistory(state))) {
      throw new Error("evented canary requires trusted benign control history")
    }
    if (state.workspaceRepository !== undefined) {
      try {
        if (parseWorkspaceRepositoryBinding(state.workspaceRepository).status !== "pending") throw new Error()
      } catch { throw new Error("evented canary requires a fresh pending repository binding") }
    }
    if (!isFreshConversationState(state) ||
      state.phase !== "admitting" ||
      (state.seen?.length ?? 0) > 1 ||
      (state.seen !== undefined && (!Array.isArray(state.seen) || !state.seen.every((id) => typeof id === "string"))) ||
      Object.keys(state.pending ?? {}).length > 0 ||
      (state.queue !== undefined && (!Array.isArray(state.queue) || state.queue.length !== 0)) ||
      (state.permissionNotifications !== undefined && (!state.permissionNotifications ||
        typeof state.permissionNotifications !== "object" || Array.isArray(state.permissionNotifications) ||
        Object.keys(state.permissionNotifications).length !== 0)) ||
      (state.slackEngaged !== undefined && state.slackEngaged !== true) ||
      (state.pending !== undefined && (!state.pending || typeof state.pending !== "object" || Array.isArray(state.pending))) ||
      (state.admissionID !== undefined && (typeof state.admissionID !== "string" || !state.admissionID ||
        !Number.isSafeInteger(state.admissionStartedAt) || (state.admissionStartedAt ?? 0) <= 0)) ||
      (state.admissionStartedAt !== undefined && (typeof state.admissionStartedAt !== "number" ||
        !Number.isSafeInteger(state.admissionStartedAt) || state.admissionStartedAt <= 0 || !state.admissionID)) ||
      (state.modelOverride !== undefined && typeof state.modelOverride !== "string") ||
      (state.transport !== undefined && state.transport !== "http" && state.transport !== "slack") ||
      (state.announcedForms !== undefined && (!Array.isArray(state.announcedForms) || state.announcedForms.length !== 0)) ||
      (state.slack !== undefined && (!state.slack || Object.keys(state.slack).some((key) => key !== "channel" && key !== "replyTs") ||
        typeof state.slack.channel !== "string" || !state.slack.channel ||
        (state.slack.replyTs !== undefined && typeof state.slack.replyTs !== "string")))) {
      throw new Error("evented canary requires a fresh conversation with no history or holds")
    }
  }

  async loadContainerImageVariant(container?: RuntimeContainer): Promise<void> {
    const stored = await this.options.storage.get<unknown>("containerImageVariant")
    if (stored !== undefined) {
      if (stored !== "evented") throw new Error("unknown container image binding; refusing to fall back")
      if (!container?.images?.evented) throw new Error("evented canary image is not configured")
      this.options.runtime.bindImage("evented")
      return
    }
    if (this.isEventedCanary() && container?.running) {
      throw new Error("running evented canary container has no durable image binding")
    }
    this.options.runtime.bindImage(undefined)
  }

  async clearSnapshot(): Promise<boolean> {
    const existing = await this.options.storage.get<ContainerSnapshot>("snapshot")
    await this.options.storage.delete("snapshot")
    return Boolean(existing)
  }

  async captureSnapshot(): Promise<void> {
    return withSpan("container.snapshot", async (span) => {
      try {
        const snapshot = await this.options.container()?.snapshotContainer({ name: "turn" })
        if (!snapshot) return
        await this.options.storage.put("snapshot", snapshot)
        span.setAttribute("snapshot.bytes", snapshot.size)
        logEvent("snapshot.saved", { bytes: snapshot.size })
        await this.options.count("snapshot.saved")
      } catch (error) {
        span.recordException(error as Error)
        logEvent("snapshot.failed")
        void this.options.count("snapshot.failed")
      }
    })
  }
}
