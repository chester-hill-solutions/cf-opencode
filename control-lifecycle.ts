import { logEvent } from "./src/log"

type StopSignal = "SIGTERM" | "SIGKILL"

export type LifecycleTask<T = unknown> = () => T | Promise<T>
export type LifecycleGate = <T>(operation: LifecycleTask<T>) => Promise<T>

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/** A FIFO asynchronous gate; rejected operations do not poison later work. */
export function createLifecycleGate(): LifecycleGate {
  let tail: Promise<void> = Promise.resolve()
  return function run<T>(operation: LifecycleTask<T>): Promise<T> {
    const result = tail.then(operation)
    tail = result.then(() => undefined, () => undefined)
    return result
  }
}

type ChildProcessLike = {
  readonly exitCode: number | null
  readonly signalCode?: NodeJS.Signals | number | null
  readonly exited: Promise<unknown>
  kill(signal?: StopSignal): unknown
}

/** Stop a child only after its exit is observable; retain the handle on failure. */
export async function stopChild<T extends ChildProcessLike>(
  child: T | undefined,
  operation: string,
): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode) return
  child.kill("SIGTERM")
  const afterTerm = await Promise.race([
    child.exited.then(() => true),
    delay(2_000).then(() => false),
  ])
  if (afterTerm) return
  child.kill("SIGKILL")
  const afterKill = await Promise.race([
    child.exited.then(() => true),
    delay(2_000).then(() => false),
  ])
  if (!afterKill) throw new Error(`${operation} process could not be stopped`)
}

/** Bun can leave exitCode null for a child terminated by a signal. */
export function openCodeRunning(child?: Bun.Subprocess): child is Bun.Subprocess & { readonly exitCode: null } {
  return child?.exitCode === null && !child.signalCode
}

/** Discard untrusted streams at launch, including loader failures and subprocess
 * writes that bypass Effect. Only the supervisor reports lifecycle metadata. */
export function launchOpenCode(command: string[], cwd: string, env: Record<string, string>) {
  const start = performance.now()
  try {
    return Bun.spawn(command, {
      cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore",
      onExit(_child, code, signal, error) {
        const reasonCode = error ? "wait_failed" : signal ? "signal" : "exit"
        logEvent("opencode.exit", { code, reasonCode, durationMs: Math.round(performance.now() - start) })
      },
    })
  } catch {
    logEvent("opencode.failed", { stage: "spawn", reasonCode: "launch_failed" })
    throw new Error("OpenCode launch failed")
  }
}
