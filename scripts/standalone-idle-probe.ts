import type { ConversationUsage } from "../src/conversation/usage"
import { proveRuntimeQuiescence } from "../src/runtime-quiescence"
import type { StandaloneConversationStorage } from "./standalone-conversation-storage"
import type { IdleObservation, IdleProbe, IdleProbeBinding } from "./standalone-idle-binding"
import { requireIdleScope } from "./standalone-idle-scope"
import { createWakeScheduler } from "./standalone-session-wake-scheduler"
import { watchLedgerActivity } from "./standalone-workspace-ledger"
import { boundWorkspaceTransaction } from "./standalone-workspace-ownership"

interface Host {
  handle: StandaloneConversationStorage
  signal: AbortSignal
  blocked(): Promise<boolean>
  lock<T>(task: () => Promise<T>): Promise<T>
  usage: Pick<ConversationUsage, "serialize" | "ledger">
}

async function snapshot({ usage, handle }: Host) {
  const ledger = await usage.ledger()
  if (ledger.conversationID !== handle.scopeID || ledger.rows.length || ledger.holds.length || ledger.legacyRows.length ||
    ledger.blockers.length || ledger.receipt) throw new Error("Unresolved usage")
  return ledger.snapshotID
}

/** A single activation-local observation, never a close intent or permission to stop. */
export function idleProbeHost(host: Host, binding?: IdleProbeBinding) {
  if (!binding) return { schedule: undefined, invalidate() {} }
  const { handle, signal, usage } = host
  const { gate, client, runtimeGeneration, getRuntimeGeneration } = binding
  const turn = { ...binding.turn }
  if (handle.scopeID !== binding.conversationID || !runtimeGeneration.trim() || !gate || !client ||
    typeof getRuntimeGeneration !== "function") throw new Error("Invalid idle observation binding")
  const bound = boundWorkspaceTransaction(handle)
  let active: IdleProbe | undefined

  function schedule(at: number): IdleProbe {
    if (active || signal.aborted || !Number.isSafeInteger(at) || at < 0) throw new Error("Idle observation unavailable")
    const epoch = gate.idle ? gate.activityEpoch : undefined
    const controller = new AbortController()
    const result = Promise.withResolvers<IdleObservation>()
    let unchanged = watchLedgerActivity(handle.fence)
    const current = () => !controller.signal.aborted && !signal.aborted && gate.activityEpoch === epoch &&
      !gate.activeUses && !gate.exclusivePending && unchanged()

    async function check() {
      if (!current() || await host.blocked() || !current()) throw new Error("Activity changed")
      const proof = bound(turn, String(handle.fence.generation), current, tx => requireIdleScope(tx, turn.sessionID))
      unchanged = watchLedgerActivity(handle.fence)
      await proof
      if (!current()) throw new Error("Scope changed")
    }

    async function observe(): Promise<IdleObservation> {
      await check()
      const before = await snapshot(host)
      const proof = await proveRuntimeQuiescence({
        client, sessionID: turn.sessionID, signal: controller.signal,
        async getRuntimeGeneration(abort) {
          if (!current()) throw new Error("Retired observation")
          const generation = await getRuntimeGeneration(abort)
          if (!current() || generation !== runtimeGeneration) throw new Error("Runtime replaced")
          return generation
        },
      })
      if (!current() || before !== await snapshot(host)) throw new Error("Usage changed")
      await check()
      return { kind: "observed", digest: proof.digest }
    }

    function finish(outcome: IdleObservation) {
      if (controller.signal.aborted) return
      scheduler.stop()
      signal.removeEventListener("abort", cancel)
      active = undefined
      controller.abort()
      result.resolve(outcome)
    }
    function cancel() { finish({ kind: "unverified" }) }

    async function run() {
      if (Date.now() < at) {
        scheduler.armWake(at - Date.now())
        return false
      }
      try {
        if (!current()) return false
        const observation = await host.lock(() => usage.serialize(() => {
          if (!current() || !gate.idle) throw new Error("Runtime busy")
          return gate.exclusive(observe)
        }))
        if (!current() || !gate.idle) return false
        finish(observation)
        return true
      } catch {
        return false
      } finally { cancel() }
    }

    const scheduler = createWakeScheduler(run, {
      intervalMs: 1000, aborted: () => controller.signal.aborted, closed: () => signal.aborted, onStartupError: cancel,
    })
    active = { result: result.promise, wakeOnce: () => scheduler.scanWakes("once"), cancel }
    signal.addEventListener("abort", cancel, { once: true })
    scheduler.armWake(at - Date.now())
    return active
  }
  return { schedule, invalidate: () => active?.cancel() }
}
