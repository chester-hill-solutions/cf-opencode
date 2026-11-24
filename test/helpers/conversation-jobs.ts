import type { ConversationState } from "../../src/state"
import { isContainerIdleRecord } from "../../src/conversation/idle-state"

export type ConversationJobID = "turn:observe" | "admission:retry" | "checkpoint:retry" | "recovery:wake" | "legacy:bootstrap" | "lease:renew" | "container:idle" | "reply:deliver" | "automation:run"

/** Test-only clock seam: advance named conversation jobs, never every future job. */
export async function makeConversationJobsDue(
  storage: DurableObjectStorage,
  ids: readonly ConversationJobID[],
  options: { queued?: boolean; checkpoint?: boolean; idle?: boolean } = {},
): Promise<void> {
  const now = Date.now()
  for (const id of ids) {
    storage.sql.exec(
      "UPDATE cf_agents_jobs SET time = ?, running = 0, execution_started_at = NULL WHERE id = ? AND capability = ?",
      now,
      id,
      "conversation-jobs",
    )
  }
  const state = await storage.get<ConversationState>("state")
  if (ids.includes("container:idle") && options.idle) {
    const idle = await storage.get<unknown>("containerIdle")
    if (isContainerIdleRecord(idle) && idle.phase === "waiting") {
      await storage.put("containerIdle", { ...idle, dueAt: now })
    }
  }
  if (!state) return
  if (options.queued) {
    const { queued: legacy, ...current } = state
    const queue = Array.isArray(state.queue) ? state.queue : legacy ? [{
      ...legacy,
      id: legacy.id ?? "legacy-queued",
      enqueuedAt: legacy.enqueuedAt ?? 0,
      source: legacy.source ?? (legacy.slack ? "slack" : "http"),
    }] : []
    if (queue[0]) await storage.put("state", {
      ...current,
      queue: [{ ...queue[0], nextAttemptAt: now }, ...queue.slice(1)],
    })
  } else if (options.checkpoint && state.checkpointPending) {
    await storage.put("state", { ...state, checkpointRetryAt: now })
  }
}

/** Trigger selected jobs without waiting for a currently blocked job body. */
export async function startConversationJobs(
  instance: { alarm(): Promise<void>; fetch(request: Request): Promise<Response> },
  storage: DurableObjectStorage,
  ids: readonly ConversationJobID[],
  options: { queued?: boolean; checkpoint?: boolean; idle?: boolean } = {},
): Promise<{ completion: Promise<void> }> {
  await instance.fetch(new Request("https://conversation/health"))
  await makeConversationJobsDue(storage, ids, options)
  const completion = instance.alarm()
  // Keep an early test assertion from turning an expected latch rejection into
  // an unhandled promise; callers still await the original completion later.
  void completion.catch(() => {})
  return { completion }
}

/** Wait until the real named-job handoff has released its durable claim. */
export async function waitForConversationJobs(storage: DurableObjectStorage): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const claims = await storage.get<Record<string, { claimID?: string }>>("conversationJobClaims")
    if (!claims || Object.keys(claims).length === 0) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("conversation lifecycle job handoff did not complete within five seconds")
}

/** Drive the real Lifecycle alarm and await its bounded handoff completion. */
export async function driveConversationJobs(
  instance: { alarm(): Promise<void>; fetch(request: Request): Promise<Response> },
  storage: DurableObjectStorage,
  ids: readonly ConversationJobID[],
  options: { queued?: boolean; checkpoint?: boolean; idle?: boolean } = {},
): Promise<void> {
  const started = await startConversationJobs(instance, storage, ids, options)
  await started.completion
  await waitForConversationJobs(storage)
}
