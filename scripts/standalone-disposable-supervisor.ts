import { z } from "zod"
import type { RuntimeUseGate } from "../src/conversation/runtime-gate"
import { waitForExit } from "./managed-process"
import type { StandaloneConversationStorage } from "./standalone-conversation-storage"
import { requireIdleScope } from "./standalone-idle-scope"
import { podmanIdentity } from "./standalone-native-lifecycle"
import { watchLedgerActivity } from "./standalone-workspace-ledger"
import { boundWorkspaceTransaction, type WorkspaceOwnershipTurn } from "./standalone-workspace-ownership"
import { admissionActive, DISPOSABLE_STOP_KEY as key } from "./standalone-disposable-fence"

const identity = podmanIdentity.extend({ startedAt: z.iso.datetime({ offset: true }) })
const observation = identity.extend({ status: z.enum(["running", "exited"]), running: z.boolean(), exitCode: z.int() })
const receipt = z.strictObject({
  identity, turn: z.strictObject({ sessionID: z.string(), operationID: z.string(), turnID: z.string() }),
  outcome: z.enum(["unknown", "exited"]),
})

/** Only the creator supplies the private control channel. Inventory cannot create one. */
export interface OwnedDisposable {
  readonly identity: z.infer<typeof identity>
  readonly disposable: true
  /** Exactly one rootless inventory match, including its current start incarnation. */
  inspect(): Promise<unknown>
  /** Synchronously issue a cooperative request on the original channel, then await its reply. */
  requestExit(): Promise<void>
  readonly exited: Promise<void>
}

interface Binding {
  conversationID: string
  turn: WorkspaceOwnershipTurn
  workload: OwnedDisposable
  gate: RuntimeUseGate
  current(): boolean
  quiescent(): boolean
}

/** Single disposable workload per empty scope. No discovery/adoption, signals or escalation. */
export function disposableSupervisor(handle: StandaloneConversationStorage, binding: Binding, timeoutMs = 5000) {
  const { workload, gate, current, quiescent } = binding
  const pin = identity.parse(workload.identity)
  const turn = { ...binding.turn }
  if (binding.conversationID !== handle.scopeID || workload.disposable !== true ||
    pin.generation !== String(handle.fence.generation) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) {
    throw new Error("Invalid disposable binding")
  }
  const inspect = workload.inspect.bind(workload)
  const requestExit = workload.requestExit.bind(workload)
  const exited = workload.exited
  const bound = boundWorkspaceTransaction(handle)
  const matches = (value: unknown) => JSON.stringify(identity.parse(value)) === JSON.stringify(pin)

  async function verify(status: "running" | "exited") {
    const [row] = z.tuple([observation]).parse(await inspect())
    const { status: state, running, exitCode, ...actual } = row
    if (!matches(actual) || state !== status || running !== (status === "running") || exitCode !== 0) {
      throw new Error("Unconfirmed disposable workload")
    }
  }

  async function stop() {
    if (admissionActive(handle) || !gate.idle || current() !== true || quiescent() !== true) return "blocked" as const
    const epoch = gate.activityEpoch
    let quiet = watchLedgerActivity(handle.fence)
    const live = () => gate.activityEpoch === epoch && !gate.exclusivePending && current() === true && quiet()
    const safe = () => !admissionActive(handle) && workload.disposable === true && matches(workload.identity) && quiescent() === true && live()
    return gate.exclusive(async () => {
      if (!safe()) return "blocked" as const
      const pending = bound(turn, pin.generation, safe, async tx => {
        const saved = await tx.get(key)
        if (saved !== undefined) {
          const prior = receipt.parse(saved)
          return matches(prior.identity) && prior.turn.sessionID === turn.sessionID &&
            prior.turn.turnID === turn.turnID && prior.turn.operationID === turn.operationID ? prior.outcome : "unknown"
        }
        await requireIdleScope(tx, turn.sessionID)
        // Commit uncertainty before any native effect. Never retry an ambiguous stop.
        await tx.put(key, { identity: pin, turn, outcome: "unknown" })
        return "claimed"
      })
      quiet = watchLedgerActivity(handle.fence)
      const outcome = await pending
      if (outcome !== "claimed") return outcome

      const deadline = performance.now() + timeoutMs
      let retired = false
      const timely = () => !retired && performance.now() < deadline && live()
      async function shutdown() {
        await verify("running")
        if (!timely() || !safe()) throw new Error("Stop retired")
        await requestExit()
        await exited
        if (!timely()) throw new Error("Exit retired")
        await verify("exited")
      }
      try {
        if (!await waitForExit(shutdown(), timeoutMs) || !timely()) return "unknown" as const
        const confirm = bound(turn, pin.generation, timely, async tx => {
          const prior = receipt.parse(await tx.get(key))
          if (prior.outcome !== "unknown" || !matches(prior.identity)) throw new Error("Stop receipt changed")
          await tx.put(key, { ...prior, outcome: "exited" })
        })
        quiet = watchLedgerActivity(handle.fence)
        await confirm
        return "exited" as const
      } finally { retired = true }
    }).catch(() => "unknown" as const)
  }
  return { stop }
}
