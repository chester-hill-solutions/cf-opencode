import { recycleRouteBackend as backend } from "../blood/api-recycle-route"
import type { RecycleRouteReplyJson, RecycleRouteStepJson, RecycleRouteStepName } from "../blood/api-recycle-route"

/**
 * Recycle the container so the next call starts the current image.
 *
 * Moved out of the Durable Object so the class keeps room for newer
 * operations. Every step is a callback into an existing collaborator; the
 * ordered gates, refusals and response payloads live in Blood, while this
 * module performs the effects.
 */
export interface RecycleDeps {
  withLock: <T>(task: () => Promise<T>) => Promise<T>
  upgradesPending: () => Promise<boolean>
  blocked: () => Promise<Response | undefined>
  stopStream: () => Promise<boolean>
  withUsageLifecycle: (task: () => Promise<Response>) => Promise<Response>
  capture: () => Promise<unknown | null>
  stop: () => Promise<boolean>
  releaseLease: () => Promise<boolean>
  clearSnapshot: () => Promise<unknown>
}

function replyOf(outcome: unknown, step: RecycleRouteStepJson): RecycleRouteReplyJson {
  return outcome ? step.onTrue : step.onFalse
}

export function recycleRoute(deps: RecycleDeps, restart?: () => void): Promise<Response> {
  const plan = backend.recycleRoutePlan({ restart: restart !== undefined && restart !== null })
  const callbacks: Record<RecycleRouteStepName, () => unknown> = {
    upgradesPending: () => deps.upgradesPending(),
    blocked: () => deps.blocked(),
    stopStream: () => deps.stopStream(),
    capture: () => deps.capture(),
    stop: () => deps.stop(),
    releaseLease: () => deps.releaseLease(),
    clearSnapshot: () => deps.clearSnapshot(),
    restart: () => restart?.(),
  }
  const run = async (steps: RecycleRouteStepJson[], index: number): Promise<Response | undefined> => {
    const step = steps[index]
    if (!step) return undefined
    const value = callbacks[step.name]()
    const outcome = step.mode === "sync" ? value : await value
    const reply = replyOf(outcome, step)
    if (reply.action === "blocked") return outcome as Response
    if (reply.action === "respond") return Response.json(reply.body, { status: reply.status })
    return run(steps, index + 1)
  }
  const locked = async (): Promise<Response> => {
    const blocked = await run(plan.lockSteps, 0)
    if (blocked) return blocked
    const usage = async (): Promise<Response> => {
      const response = await run(plan.usageSteps, 0)
      return response ?? Response.json(plan.success.body, { status: plan.success.status })
    }
    return plan.usageLifecycle ? deps.withUsageLifecycle(usage) : usage()
  }
  return plan.locked ? deps.withLock(locked) : locked()
}
