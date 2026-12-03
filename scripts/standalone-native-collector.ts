import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, mkdir, readFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import type { StowNativeWriterHost } from "../src/conversation/stow-native-writer"
import { durableCreate } from "./workspace-check-docker"

interface CollectorBundle {
  job: unknown
  identity: unknown
  reservation: unknown
  owner: unknown
}

interface RunnerResult { status: number | null; stdout: string }

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function isQualifiedMachine(value: unknown): value is Record<string, unknown> & { identityHash: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const machine = value as Record<string, unknown>
  return machine.profile === "offline-qemu-arm64-v1" && machine.accelerator === "hvf" && typeof machine.identityHash === "string"
}

async function persistHandoff(directory: string, handoff: unknown): Promise<void> {
  const handoffPath = join(directory, "handoff.json")
  const handoffBytes = JSON.stringify(handoff)
  try { await durableCreate(directory, handoffPath, handoffBytes) }
  catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
    if (await readFile(handoffPath, "utf8") !== handoffBytes) throw new Error("Native writer private handoff changed")
  }
}

async function runOrRecoverProof(run: (mode: "execute" | "recover", directory: string) => Promise<RunnerResult>,
  directory: string, requestID: string): Promise<unknown> {
  const jobDirectory = join(directory, requestID)
  const markerPath = join(jobDirectory, "machine-started.json")
  const resultPath = join(jobDirectory, "machine-result.json")
  const execution = await run(existsSync(markerPath) ? "recover" : "execute", directory)
  if (execution.status === 0) return JSON.parse(execution.stdout).proof
  if (!existsSync(resultPath)) throw new Error("Native job outcome is unknown; no relaunch is permitted")
  const recovered = await run("recover", directory)
  if (recovered.status !== 0) throw new Error("Native job result could not be recovered; no relaunch is permitted")
  return JSON.parse(recovered.stdout).proof
}

/** Local-only collector bridge. The machine runner is imported only when opted in by a trusted host. */
export function createStandaloneNativeCollector(input: {
  host: StowNativeWriterHost
  repositoryRoot: string
  privateRoot: string
  collectorID: string
  onRunnerStarted?(requestID: string, mode: "execute" | "recover", pid: number): void
  afterProofReady?(requestID: string): Promise<void>
  afterProofSubmitted?(requestID: string): Promise<void> | void
}) {
  const root = resolve(input.privateRoot)
  let identityPromise: Promise<unknown> | undefined

  async function identity() {
    identityPromise ??= (async () => {
      const { getOfflineQemuIdentity } = await import("../bench/hybrid/vm/run")
      return getOfflineQemuIdentity("hvf")
    })()
    return identityPromise
  }

  async function readBounded(stream: ReadableStream<Uint8Array>, limit: number, overflow: () => void): Promise<string> {
    const reader = stream.getReader(), parts: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        if (size + next.value.byteLength > limit) { overflow(); continue }
        size += next.value.byteLength
        parts.push(next.value)
      }
    } finally { reader.releaseLock() }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const part of parts) { bytes.set(part, offset); offset += part.byteLength }
    return new TextDecoder().decode(bytes)
  }

  async function run(mode: "execute" | "recover", directory: string, requestID: string): Promise<RunnerResult> {
    const runner = join(input.repositoryRoot, "bench/hybrid/harness/native-writer-runner.ts")
    const child = Bun.spawn({
      cmd: [process.execPath, "--no-env-file", runner, mode, directory, "handoff.json"],
      cwd: input.repositoryRoot,
      env: { PATH: `${dirname(process.execPath)}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin`, HOME: "/nonexistent", LANG: "C" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    })
    let overflow = false, timedOut = false
    const overflowKill = () => { overflow = true; child.kill("SIGKILL") }
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, 240_000)
    try {
      try { input.onRunnerStarted?.(requestID, mode, child.pid) }
      catch (error) {
        child.kill("SIGKILL")
        await child.exited
        throw error
      }
      const [status, stdout] = await Promise.all([
        child.exited,
        readBounded(child.stdout, 8 * 1024 * 1024, overflowKill),
        readBounded(child.stderr, 8 * 1024 * 1024, overflowKill),
      ])
      return { status: overflow || timedOut ? null : status, stdout }
    } finally { clearTimeout(timer) }
  }

  async function collect(requestID: string): Promise<void> {
    if (!REQUEST_ID.test(requestID)) throw new Error("Invalid native writer collector request")
    const machine = await identity()
    if (!isQualifiedMachine(machine)) throw new Error("Local native writer machine identity is not qualified")
    const claimNonce = createHash("sha256").update(`${input.collectorID}:${requestID}`).digest("base64url")
    const claim = await input.host.claim(requestID, machine, input.collectorID, claimNonce)
    if (!claim.claimed || !claim.bundle) return
    const bundle = claim.bundle as unknown as CollectorBundle
    const hydrated = await input.host.input(requestID)
    const handoff: CollectorBundle & { snapshot: unknown } = { ...bundle, job: hydrated.job, snapshot: hydrated.snapshot }
    const directory = join(root, requestID)
    await mkdir(root, { recursive: true, mode: 0o700 })
    await chmod(root, 0o700)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await chmod(directory, 0o700)
    await persistHandoff(directory, handoff)
    let proof: unknown
    try { proof = await runOrRecoverProof((mode, path) => run(mode, path, requestID), directory, requestID) }
    catch (error) {
      if (existsSync(join(directory, requestID, "machine-started.json"))) await input.host.markUnverified(requestID, claimNonce)
      throw error
    }
    await input.afterProofReady?.(requestID)
    await input.host.submitProof(requestID, claimNonce, proof)
    await input.afterProofSubmitted?.(requestID)
  }

  return { collect }
}
