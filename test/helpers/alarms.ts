import { expect } from "vitest"
import { runInDurableObject } from "cloudflare:test"

/**
 * A Durable Object that owns a durable alarm and can run its handler.
 * Conversations and settings mailboxes both qualify.
 */
export interface AlarmObject extends Rpc.DurableObjectBranded {
  alarm(): void | Promise<void>
}

export type AlarmStep =
  /** Finish. An optional wait still runs first, for a final settle window. */
  | { action: "done"; waitMs?: number }
  | { action: "wait"; waitMs: number }
  | { action: "run" }

export interface AlarmSettlement {
  /** Maximum number of probes before the settlement fails. */
  attempts: number
  /** Inspect the alarm currently scheduled (null when none) and choose the next step. */
  decide(alarm: number | null): AlarmStep
  /** Failure when the probe budget runs out. */
  message: string
}

/** Poll a Durable Object's durable alarm, applying one policy step per probe. */
export async function settleAlarm<O extends AlarmObject>(
  stub: DurableObjectStub<O>,
  settlement: AlarmSettlement,
): Promise<void> {
  for (let attempt = 0; attempt < settlement.attempts; attempt++) {
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())
    const step = settlement.decide(alarm)
    if (step.action === "run") {
      await runInDurableObject(stub, instance => instance.alarm())
      continue
    }
    if (step.waitMs !== undefined) await new Promise(resolve => setTimeout(resolve, step.waitMs))
    if (step.action === "done") return
  }
  throw new Error(settlement.message)
}

/**
 * Let a conversation left in a running phase finish the lifecycle alarm it
 * queued for itself.
 *
 * The alarm runs after the test's last await. If the worker tears down first,
 * the handler logs during teardown and its console RPC can still be pending
 * when the worker closes - the intermittent
 * `Closing rpc while "onUserConsoleLog" was pending` failure.
 */
export async function waitForQuietAlarm<O extends AlarmObject>(stub: DurableObjectStub<O>): Promise<void> {
  let quiet = 0
  await settleAlarm(stub, {
    attempts: 40,
    message: "lifecycle alarm did not settle",
    decide(alarm) {
      const due = alarm !== null && alarm <= Date.now()
      quiet = due ? 0 : quiet + 1
      // A due alarm needs a turn to run; a quiet one needs time for the
      // continuations it queued through waitUntil to settle too.
      if (quiet >= 2) return { action: "done", waitMs: 50 }
      return { action: "wait", waitMs: due ? 10 : 50 }
    },
  })
}

/**
 * Let an intake mailbox finish any delivery it armed for itself.
 *
 * A lost acknowledgement leaves the row pending with a backoff alarm, so an
 * assertion right after a manual alarm can still read `attempts: 1, pending`.
 * Poll the durable alarm instead: sleep while it is scheduled in the future,
 * run it once it is due, and return when no alarm is scheduled. An automatic
 * alarm can already be running at that point, so callers should also verify
 * the event's actual receipt. A claimed dispatch reserves its backoff wake
 * in the future, allowing the current delivery to finish.
 */
export async function runAlarmToRest<O extends AlarmObject>(stub: DurableObjectStub<O>): Promise<void> {
  await settleAlarm(stub, {
    attempts: 200,
    message: "mailbox alarm did not settle",
    decide(alarm) {
      if (alarm === null) return { action: "done" }
      if (alarm > Date.now()) return { action: "wait", waitMs: Math.min(50, alarm - Date.now()) }
      return { action: "run" }
    },
  })
}

export interface ClearAlarmOptions<O extends AlarmObject> {
  /** Runs before the alarm is deleted, e.g. to stop a scheduler that would re-arm it. */
  beforeClear?(instance: O): Promise<void>
}

/** Delete the object's alarm and prove it is gone. */
export async function clearAlarm<O extends AlarmObject>(
  stub: DurableObjectStub<O>,
  options: ClearAlarmOptions<O> = {},
): Promise<void> {
  await runInDurableObject(stub, async (instance, state) => {
    await options.beforeClear?.(instance)
    await state.storage.deleteAlarm()
    expect(await state.storage.getAlarm()).toBeNull()
  })
}
