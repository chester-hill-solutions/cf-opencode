import { join } from "node:path"
import { WORKSPACE_PROJECT_SETUP_GUEST_EXIT, type WorkspaceProjectSetupGuestFailureStage,
  type WorkspaceProjectSetupInput, type WorkspaceProjectSetupProfile } from "../src/workspace-project-setup"
import { durableCreate, inspectCheckerImage, removeOwned, type DockerResult, type DockerRunner } from "./workspace-check-docker"

const profileLabel = "org.aboiteau.setup.profile"
const dockerProfile = {
  label: profileLabel,
  value: "bun-project-offline-v1",
  entrypoint: ["/usr/local/bin/bun", "--no-env-file", "--no-install", "/opt/aboiteau-project-setup/runtime/project-setup/bootstrap.ts"],
}
const inspectTimeoutMs = 10_000
const installTimeoutMs = 300_000
const inspectBudget = { timeoutMs: inspectTimeoutMs }

type Outcome = "passed" | "failed" | "timeout" | "collector_error" | "cleanup_unknown"
type PackageSet = WorkspaceProjectSetupInput["packages"]
interface Execution {
  outcome: Outcome; exitCode: number | null; packages: PackageSet; detail?: string
  checkerFailureStage?: WorkspaceProjectSetupGuestFailureStage
  unverifiedPackage?: string
}
export interface ProjectSetupEvidence extends Execution {
  schemaVersion: 1
  provenance: "local_operator"
  profile: WorkspaceProjectSetupProfile
  startedAt: number
  finishedAt: number
  cleanupConfirmed: boolean
  lifecycleHooks: "disabled"
  network: "disabled"
}

function dockerCreateArgs(imageID: string, id: string, name: string): string[] {
  return ["create", "--pull=never", "--name", name, "--label", `org.aboiteau.check.request=${id}`,
    "--label", `org.aboiteau.check.collector=${id}`, "--label", `${profileLabel}=${dockerProfile.value}`,
    "--user", "65532:65532", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", "2147483648", "--memory-swap", "2147483648", "--cpus", "1", "--pids-limit", "64", "--ulimit", "nofile=512:512",
    "--tmpfs", "/workspace:rw,nosuid,nodev,noexec,size=1073741824,uid=65532,gid=65532,mode=0700",
    "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=67108864,uid=65532,gid=65532,mode=0700",
    "--workdir", "/workspace", "--log-driver", "none", "--interactive", imageID]
}

function requireDockerSuccess(result: DockerResult, message: string) {
  if (result.timedOut || result.outputExceeded || result.exitCode !== 0) throw new Error(message)
}

function dockerJSON(result: DockerResult, message: string): unknown {
  requireDockerSuccess(result, message)
  if (result.stdoutBytes !== result.stdout.byteLength) throw new Error(message)
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(result.stdout))
}

function parseCheckerState(value: unknown) {
  if (!Array.isArray(value) || value.length !== 1) throw new Error("The checker exit state was unavailable.")
  const state = value[0]?.State
  if (state?.Status !== "exited" || state.Running !== false || typeof state.OOMKilled !== "boolean" || !byteExit(state.ExitCode)) {
    throw new Error("The checker exit state was unavailable.")
  }
  return { exitCode: Number(state.ExitCode), oom: state.OOMKilled }
}

function byteExit(value: number): boolean { return Number.isInteger(value) && value >= 0 && value <= 255 }

const changedChecker = () => new Error("The created checker did not match the approved isolated configuration.")

function configuration(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw changedChecker()
  return value as Record<string, unknown>
}

function verifySetupIsolation(value: unknown) {
  const host = configuration(value)
  if (host.NetworkMode !== "none" || host.ReadonlyRootfs !== true || host.Privileged !== false) throw changedChecker()
  if (host.Binds !== null && host.Binds !== undefined && (!Array.isArray(host.Binds) || host.Binds.length)) throw changedChecker()
}

function verifyCreatedChecker(value: unknown, entry: { imageID: string; id: string; env: string[] }) {
  if (!Array.isArray(value) || value.length !== 1) throw changedChecker()
  const container = configuration(value[0]), config = configuration(container.Config), labels = configuration(config.Labels)
  if (container.Image !== entry.imageID || config.User !== "65532:65532" || labels["org.aboiteau.check.request"] !== entry.id ||
    labels["org.aboiteau.check.collector"] !== entry.id) throw changedChecker()
  verifySetupIsolation(container.HostConfig)
  // Docker client proxy settings can add environment variables during create.
  if (!Array.isArray(config.Env) || JSON.stringify([...config.Env].sort()) !== JSON.stringify([...entry.env].sort())) throw new Error("Checker environment not allowed")
}

async function inspectProjectSetupImage(docker: DockerRunner, checker: WorkspaceProjectSetupProfile["checker"]): Promise<string[]> {
  const image = dockerJSON(await docker(["image", "inspect", checker.imageID], inspectBudget), "The pinned local checker image was unavailable.")
  if (inspectCheckerImage(image, checker.imageID, dockerProfile) !== checker.platform) throw new Error("The local checker platform differs from the profile.")
  return (image as [{ Config: { Env: string[] } }])[0].Config.Env
}

function expectedResult(value: unknown, packages: PackageSet) {
  const expected = JSON.stringify({ schemaVersion: 1, packages })
  if (JSON.stringify(value) !== expected) throw new Error("The checker response did not verify the expected installed packages.")
}

const guestFailureDetails: Record<WorkspaceProjectSetupGuestFailureStage, string> = {
  frame: "The checker could not verify or stage the input frame.",
  runtime: "The checker runtime did not match the pinned Bun and platform.",
  cache_unpack: "Bun could not unpack the approved cache.",
  frozen_install: "Bun did not complete the frozen offline installation.",
  verify_outputs: "The checker did not verify the locked package outputs or unchanged inputs.",
}
const guestFailureStages = Object.keys(WORKSPACE_PROJECT_SETUP_GUEST_EXIT) as WorkspaceProjectSetupGuestFailureStage[]

function failedSetup(state: ReturnType<typeof parseCheckerState>, result: DockerResult, packages: PackageSet): Execution {
  const failure = { outcome: "failed" as const, exitCode: state.exitCode, packages: [] }
  if (state.oom) return { ...failure, detail: "The checker exceeded its memory limit." }
  const stage = guestFailureStages.find(key => WORKSPACE_PROJECT_SETUP_GUEST_EXIT[key] === state.exitCode)
  if (!stage) return { ...failure, detail: "The disposable checker did not verify the project install." }
  const message = new TextDecoder().decode(result.stderr).trim()
  const unverified = stage === "verify_outputs" && packages.find(pkg => message === `unverified-package=${pkg.name}`)
  return { ...failure, checkerFailureStage: stage, detail: guestFailureDetails[stage], ...(unverified ? { unverifiedPackage: unverified.name } : {}) }
}

async function startSetup(input: { docker: DockerRunner; name: string; inputStream: ReadableStream<Uint8Array>; packages: PackageSet; timeoutMs: number }): Promise<Execution> {
  const { docker, name, inputStream, packages, timeoutMs } = input
  const result = await docker(["start", "--attach", "--interactive", name], { timeoutMs: Math.min(installTimeoutMs, Math.max(1, timeoutMs)), inputStream })
  if (result.timedOut) return { outcome: "timeout", exitCode: null, packages: [] }
  if (result.outputExceeded) return { outcome: "collector_error", exitCode: null, packages: [], detail: "The checker exceeded its output limit." }
  const state = parseCheckerState(dockerJSON(await docker(["inspect", name], inspectBudget), "The checker exit state was unavailable."))
  if (state.exitCode !== 0) return failedSetup(state, result, packages)
  expectedResult(dockerJSON(result, "The checker result was unavailable."), packages)
  return { outcome: "passed", exitCode: 0, packages }
}

export async function runProjectSetupDocker(input: {
  docker: DockerRunner; out: string; profile: WorkspaceProjectSetupProfile; stream: ReadableStream<Uint8Array>; packages: PackageSet; timeoutMs?: number
}): Promise<ProjectSetupEvidence> {
  const { docker, out, profile, stream, packages, timeoutMs = installTimeoutMs } = input
  const id = crypto.randomUUID(), name = "aboiteau-project-setup-" + id
  const startedAt = Date.now()
  let create: DockerResult | undefined
  let attempted = false
  let cleanupConfirmed = true
  let result: Execution
  try {
    const env = await inspectProjectSetupImage(docker, profile.checker)
    await durableCreate(out, join(out, "attempt.json"), JSON.stringify({ schemaVersion: 1, profile, id, name, startedAt }, null, 2) + "\n")
    attempted = true
    create = await docker(dockerCreateArgs(profile.checker.imageID, id, name), inspectBudget)
    requireDockerSuccess(create, "The project setup checker could not be created.")
    verifyCreatedChecker(dockerJSON(await docker(["inspect", name], inspectBudget), "The created checker was unavailable."),
      { imageID: profile.checker.imageID, id, env })
    result = await startSetup({ docker, name, inputStream: stream, packages, timeoutMs })
  } catch (error) {
    result = { outcome: "collector_error", exitCode: null, packages: [], detail: error instanceof Error ? error.message : "The project setup checker was unavailable." }
  } finally {
    if (attempted) cleanupConfirmed = await removeOwned(docker, name, id, id).catch(() => false) && Boolean(create && !create.timedOut)
  }
  const evidence: ProjectSetupEvidence = { ...result, outcome: cleanupConfirmed ? result.outcome : "cleanup_unknown",
    schemaVersion: 1, provenance: "local_operator", profile, startedAt, finishedAt: Date.now(), cleanupConfirmed, lifecycleHooks: "disabled", network: "disabled" }
  await durableCreate(out, join(out, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n")
  return evidence
}
