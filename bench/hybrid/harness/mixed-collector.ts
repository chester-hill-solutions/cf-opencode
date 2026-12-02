#!/usr/bin/env bun
import { randomUUID } from "node:crypto"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { fixtureFiles } from "../../comparison/fixtures.ts"
import { materialize } from "../../comparison/prepare"
import { checkTask } from "../../comparison/oracle"
import { expectedLedgerFiles } from "./workspace-fixture.ts"
import { boundedDockerRunner, readLocalCheck, type DockerOptions, type DockerResult, type DockerRunner } from "../../../scripts/workspace-check-docker"
import { runWorkspaceCheckRunner } from "../../../scripts/workspace-check-runner"
import { offlineQemuBackend } from "../../../scripts/workspace-check-machine"
import { getOfflineQemuIdentity, runOfflineQemuCheck } from "../vm/run"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../../../src/workspace-repository"
import { parseWorkspaceCheckCollectorClaim } from "../../../src/workspace-check-dispatch"
import { verifyWorkspaceCheckSnapshot } from "../../../src/workspace-check-snapshot"
import { readWorkspaceCheckSnapshot } from "../../../workspace-check-snapshot"
import type { WorkspaceFetcher } from "../../../scripts/lib/workspace-api"

function gitEnv(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
  }
}

function git(repository: string, home: string, args: string[], extraEnv: Record<string, string> = {}): string {
  const result = Bun.spawnSync(["git", "-C", repository, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    env: { ...gitEnv(home), ...extraEnv }, stdout: "pipe", stderr: "pipe", timeout: 20_000,
  })
  if (result.exitCode !== 0) throw new Error(`isolated Git failed (${args[0]}): ${result.stderr.toString().slice(0, 1000)}`)
  return result.stdout.toString().trim()
}

export async function prepareBase() {
  const root = await mkdtemp(join(tmpdir(), "aboiteau-mixed-base-"))
  try {
    await chmod(root, 0o700)
    const home = join(root, "private-home"), repository = join(root, "checkout")
    await mkdir(home, { mode: 0o700 }); await mkdir(repository, { mode: 0o700 })
    const baseCommit = await materialize("ledger", repository)
    git(repository, home, ["remote", "add", "origin", "https://github.com/example/aboiteau-mixed-fixture"])
    git(repository, home, ["switch", "-c", "aboiteau/check"])
    const binding = parseWorkspaceRepositoryReceipt({
      schemaVersion: 1, bindingID: randomUUID(), repository: "https://github.com/example/aboiteau-mixed-fixture",
      baseBranch: "main", workingBranch: "aboiteau/check", status: "bound", baseCommit,
    }) satisfies WorkspaceRepositoryReceipt
    const snapshot = await readWorkspaceCheckSnapshot(repository, binding, baseCommit)
    const verified = await verifyWorkspaceCheckSnapshot(snapshot)
    if (verified.commit !== baseCommit || verified.workspaceRepository.bindingID !== binding.bindingID) throw new Error("synthetic Git base snapshot identity mismatch")
    const expectedPaths = Object.keys(fixtureFiles.ledger).sort()
    if (JSON.stringify(verified.files.map(file => file.path).sort()) !== JSON.stringify(expectedPaths)) throw new Error("synthetic Git base file set mismatch")
    for (const file of verified.files) {
      if (file.mode !== "100644" || Buffer.from(file.contentBase64, "base64").compare(Buffer.from(fixtureFiles.ledger[file.path], "utf8")) !== 0) {
        throw new Error(`synthetic Git base bytes mismatch: ${file.path}`)
      }
    }
    await writeFile(join(root, "binding.json"), JSON.stringify(binding), { mode: 0o600 })
    await writeFile(join(root, "metadata.json"), JSON.stringify({ home, repository, baseCommit }), { mode: 0o600 })
    return { root, repository, binding, baseCommit, baseSnapshot: snapshot }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

type GitMetadata = { home: string; repository: string; baseCommit: string }
type ObservedFile = { path: string; data: number[]; mode: number; executable?: boolean }

function observedBytes(file: ObservedFile, expected: Record<string, string>, paths: Set<string>) {
  if (!Object.hasOwn(expected, file.path) || !Array.isArray(file.data) || file.mode !== 0o644 || (file.executable !== undefined && file.executable !== false) || paths.has(file.path)) {
    throw new Error("observed Stow revision file metadata mismatch")
  }
  const data = Uint8Array.from(file.data)
  if (Buffer.from(data).compare(Buffer.from(expected[file.path], "utf8")) !== 0) throw new Error(`observed Stow revision bytes mismatch: ${file.path}`)
  return data
}

function verifiedObservedFiles(expected: Record<string, string>, observed: ObservedFile[]) {
  if (!Array.isArray(observed) || observed.length !== Object.keys(expected).length) throw new Error("observed Stow revision file set mismatch")
  const observedByPath = new Map<string, Uint8Array>()
  const paths = new Set<string>()
  for (const file of observed) {
    observedByPath.set(file.path, observedBytes(file, expected, paths))
    paths.add(file.path)
  }
  return observedByPath
}

async function writeObservedFixture(repository: string, expected: Record<string, string>, observed: ObservedFile[]) {
  const observedByPath = verifiedObservedFiles(expected, observed)
  for (const path of Object.keys(expected).sort()) {
    const target = resolve(repository, path)
    if (!target.startsWith(`${repository}${sep}`)) throw new Error("expected fixture path escaped synthetic repository")
    await mkdir(dirname(target), { recursive: true })
    const bytes = observedByPath.get(path)
    if (!bytes) throw new Error(`observed Stow revision bytes missing: ${path}`)
    await writeFile(target, bytes, { mode: 0o644 })
    await chmod(target, 0o644)
  }
}

function createChildCommit(metadata: GitMetadata, revisionID: string) {
  git(metadata.repository, metadata.home, ["add", "-f", "--", ...Object.keys(expectedLedgerFiles()).sort()])
  const tree = git(metadata.repository, metadata.home, ["write-tree"])
  const identity = {
    GIT_AUTHOR_NAME: "Aboiteau Workspace", GIT_AUTHOR_EMAIL: "workspace@aboiteau.invalid", GIT_AUTHOR_DATE: "@0 +0000",
    GIT_COMMITTER_NAME: "Aboiteau Workspace", GIT_COMMITTER_EMAIL: "workspace@aboiteau.invalid", GIT_COMMITTER_DATE: "@0 +0000",
  }
  const commit = git(metadata.repository, metadata.home, ["commit-tree", tree, "-p", metadata.baseCommit, "-m", `Workspace revision ${revisionID}`], identity)
  git(metadata.repository, metadata.home, ["update-ref", "refs/heads/aboiteau/check", commit])
  git(metadata.repository, metadata.home, ["reset", "--hard", commit])
  if (git(metadata.repository, metadata.home, ["rev-parse", `${commit}^`]) !== metadata.baseCommit) throw new Error("mixed child commit parent mismatch")
  if (git(metadata.repository, metadata.home, ["status", "--porcelain", "--untracked-files=all"]) !== "") throw new Error("mixed child checkout is not clean")
  return { tree, commit }
}

function assertChildSnapshot(snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>, expected: Record<string, string>, identity: { binding: WorkspaceRepositoryReceipt; commit: string; tree: string }) {
  if (snapshot.commit !== identity.commit || snapshot.tree !== identity.tree || snapshot.workspaceRepository.bindingID !== identity.binding.bindingID) throw new Error("mixed child Git snapshot identity mismatch")
  if (snapshot.files.length !== Object.keys(expected).length) throw new Error("mixed child file set mismatch")
  for (const file of snapshot.files) {
    if (file.mode !== "100644" || Buffer.from(file.contentBase64, "base64").compare(Buffer.from(expected[file.path], "utf8")) !== 0) throw new Error(`mixed child snapshot bytes mismatch: ${file.path}`)
  }
}

export async function prepareChild(root: string, revisionID: string, observedPath: string) {
  const real = resolve(root), prefix = resolve(tmpdir()) + sep
  if (!real.startsWith(prefix) || !real.includes("aboiteau-mixed-base-") || !/^[0-9a-f-]{36}$/.test(revisionID)) throw new Error("invalid mixed fixture child identity")
  const metadata = JSON.parse(await Bun.file(join(real, "metadata.json")).text()) as GitMetadata
  const binding = parseWorkspaceRepositoryReceipt(JSON.parse(await Bun.file(join(real, "binding.json")).text()))
  const expected = expectedLedgerFiles()
  const observed = JSON.parse(await Bun.file(resolve(observedPath)).text()) as ObservedFile[]
  await writeObservedFixture(metadata.repository, expected, observed)
  const { commit, tree } = createChildCommit(metadata, revisionID)
  const raw = await readWorkspaceCheckSnapshot(metadata.repository, binding, commit)
  const snapshot = await verifyWorkspaceCheckSnapshot(raw)
  assertChildSnapshot(snapshot, expected, { binding, commit, tree })
  // Every path and byte above matched the trusted L1 fixture before this independent local evaluation.
  await checkTask("L1", metadata.repository)
  return { commit, parent: metadata.baseCommit, tree: snapshot.tree, snapshotSHA256: snapshot.snapshotSHA256,
    oracle: { taskID: "L1", passed: true, tree: snapshot.tree } }
}

async function collectEvidence(directory: string) {
  const { readdir, readFile } = await import("node:fs/promises")
  const entries = await readdir(directory, { withFileTypes: true })
  const evidence: unknown[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/.test(entry.name)) continue
    const path = join(directory, entry.name, "evidence")
    try {
      const local = await readLocalCheck(path)
      if (!local.receipt) continue
      evidence.push({
        path,
        receipt: local.receipt,
        stdout: await readFile(join(path, "stdout.log"), "utf8"),
        stderr: await readFile(join(path, "stderr.log"), "utf8"),
      })
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error
    }
  }
  return evidence
}

export async function runCollector({ url, directory, collectorID, imageID, token }: {
  url: string; directory: string; collectorID: string; imageID: string; token: string
}) {
  const realDocker = boundedDockerRunner()
  let startCount = 0
  const docker: DockerRunner = async (args: string[], options: DockerOptions): Promise<DockerResult> => {
    if (args[0] === "start") startCount++
    return realDocker(args, options)
  }
  const runner = await pollForCompletion({ url, directory, collectorID, imageID, token, docker })
  if (startCount !== 1) throw new Error(`expected one real Docker start; observed ${startCount}`)
  const evidence = await oneReceipt(directory)
  await assertContainerRemoved(evidence.receipt.request.requestID)
  return { runner, evidence, dockerStarts: startCount, cleanup: "no matching local checker container remains" }
}

export async function runMachineCollector({ url, directory, collectorID, imageID, token }: {
  url: string; directory: string; collectorID: string; imageID: string; token: string
}) {
  const machineContext = await createMachineContext(imageID)
  const { machine } = machineContext
  const runner = await pollForCompletion({ url, directory, collectorID, imageID, token, machine })
  if (runner.status !== "completed") throw new Error("offline VM collector did not complete")
  const evidence = await oneReceipt(directory)
  const saved = JSON.parse(await Bun.file(join(evidence.path, "machine-result.json")).text()) as {
    identityHash: string; state: "completed" | "not_run"; startedAt: number; finishedAt: number;
    result: null | { vmStarted: boolean; qemuStopped: boolean; cleanupConfirmed: boolean; status: string; requestID: string;
      imageID: string; commitOID: string; treeOID: string; snapshotSHA256: string; qemuSHA256: string;
      kernelSHA256: string; rootfsSHA256: string | null; initramfsSHA256: string | null; accelerator: string | null;
      runnerSHA256: string; guestInitSHA256: string; rootfsPreparerSHA256: string;
      qemuStartedAt: string | null; qemuFinishedAt: string | null; qemuExitCode: number | null; qemuSignal: string | null;
      invocation: string[]; stdoutBytes: number; stderrBytes: number; stdoutSHA256: string | null; stderrSHA256: string | null }
  }
  assertSavedMachineTime(saved, machine.identityHash, evidence.receipt)
  if (saved.state === "not_run") {
    assertMachineNotRun(saved, evidence.receipt)
    return notRunMachineResult({ runner, evidence, qemuInvocations: machineContext.invocations, machine, saved })
  }
  if (!saved.result) throw new Error("offline VM result is missing")
  assertSavedMachineEvidence(saved, machine.identityHash, evidence.receipt, imageID)
  return {
    runner, evidence, dockerStarts: 0, vmInvocations: machineContext.invocations, vmStarts: Number(saved.result.vmStarted),
    additionalVMStarts: Math.max(0, machineContext.invocations - 1),
    machine: { identity: JSON.parse(machine.identityJSON), startedAt: saved.startedAt, finishedAt: saved.finishedAt, result: saved.result },
    cleanup: "QEMU exited and its private job files were removed",
  }
}

async function createMachineContext(imageID: string) {
  const identity = await getOfflineQemuIdentity("hvf")
  if (identity.imageID !== imageID) throw new Error("offline VM identity does not match configured image")
  const context = { invocations: 0 }
  const machine = offlineQemuBackend(identity, async (input, options) => {
    context.invocations++
    return runOfflineQemuCheck(input, options)
  })
  return { identity, machine, get invocations() { return context.invocations } }
}

function assertSavedMachineTime(saved: { identityHash: string; startedAt: number; finishedAt: number }, identityHash: string,
  receipt: Awaited<ReturnType<typeof oneReceipt>>["receipt"]) {
  const valid = saved.identityHash === identityHash && Number.isSafeInteger(saved.startedAt) &&
    Number.isSafeInteger(saved.finishedAt) && saved.finishedAt >= saved.startedAt &&
    receipt.startedAt === saved.startedAt && receipt.finishedAt === saved.finishedAt
  if (!valid) throw new Error("offline VM result timestamps or identity do not match receipt")
}

function assertMachineNotRun(saved: { result: unknown }, receipt: Awaited<ReturnType<typeof oneReceipt>>["receipt"]) {
  if (saved.result !== null || receipt.outcome !== "not_run" || receipt.freshness.before === "matched") {
    throw new Error("offline VM not-run result does not match freshness")
  }
}

function notRunMachineResult(input: {
  runner: Awaited<ReturnType<typeof pollForCompletion>>
  evidence: Awaited<ReturnType<typeof oneReceipt>>
  qemuInvocations: number
  machine: ReturnType<typeof offlineQemuBackend>
  saved: { startedAt: number; finishedAt: number }
}) {
  return { runner: input.runner, evidence: input.evidence, dockerStarts: 0, vmInvocations: input.qemuInvocations, vmStarts: 0, additionalVMStarts: 0,
    machine: { identity: JSON.parse(input.machine.identityJSON), startedAt: input.saved.startedAt, finishedAt: input.saved.finishedAt, result: null },
    cleanup: "QEMU was not started because source freshness was stale or unknown" }
}

function assertSavedMachineEvidence(saved: {
  identityHash: string; startedAt: number; finishedAt: number
  result: { vmStarted: boolean; qemuStopped: boolean; cleanupConfirmed: boolean; status: string; requestID: string; imageID: string;
    commitOID: string; treeOID: string; snapshotSHA256: string }
}, identityHash: string, receipt: Awaited<ReturnType<typeof oneReceipt>>["receipt"], imageID: string) {
  const result = saved.result
  const receiptMatches = machineReceiptMatches(result, receipt, imageID)
  if (saved.identityHash !== identityHash || !result.vmStarted || !result.qemuStopped || !result.cleanupConfirmed || result.status !== "completed" || !receiptMatches) {
    throw new Error("saved offline VM result does not match completed receipt")
  }
  assertMachineTimes(saved, receipt)
}

function machineReceiptMatches(result: { requestID: string; imageID: string; commitOID: string; treeOID: string; snapshotSHA256: string },
  receipt: Awaited<ReturnType<typeof oneReceipt>>["receipt"], imageID: string) {
  return result.requestID === receipt.request.requestID && result.imageID === imageID &&
    result.commitOID === receipt.request.commitOID && result.treeOID === receipt.treeOID &&
    result.snapshotSHA256 === receipt.sourceSHA256
}

function assertMachineTimes(saved: { startedAt: number; finishedAt: number }, receipt: Awaited<ReturnType<typeof oneReceipt>>["receipt"]) {
  const validTimes = Number.isSafeInteger(saved.startedAt) && Number.isSafeInteger(saved.finishedAt) && saved.finishedAt >= saved.startedAt
  if (!validTimes || receipt.startedAt !== saved.startedAt || receipt.finishedAt !== saved.finishedAt) {
    throw new Error("offline VM start/stop timestamps do not match persisted receipt")
  }
}

type RunnerConfig = { url: string; directory: string; collectorID: string; imageID: string; token: string }
type ClaimAck = { attemptID: string; claimRequestID: string }
type CompletionAck = { status: string; requestID: string; completionSHA256: string; attemptID: string; outcome: string; cleanupConfirmed: boolean }

function claimAck(value: unknown): ClaimAck | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const claim = (value as { claim?: unknown }).claim
  if (!claim || typeof claim !== "object" || Array.isArray(claim)) return undefined
  const item = claim as Record<string, unknown>
  return typeof item.attemptID === "string" && typeof item.claimRequestID === "string"
    ? { attemptID: item.attemptID, claimRequestID: item.claimRequestID } : undefined
}

function completionAck(value: unknown): CompletionAck | undefined {
  const outer = recordField(value)
  if (!outer) return undefined
  const item = recordField(outer.execution)
  if (!item) return undefined
  const attempt = recordField(item.attempt)
  if (!attempt) return undefined
  const receipt = recordField(item.receipt)
  if (!receipt) return undefined
  return completedAck(item, attempt, receipt)
}

function completedAck(item: Record<string, unknown>, attempt: Record<string, unknown>, receipt: Record<string, unknown>) {
  if (item.status !== "completed") return undefined
  const requestID = stringField(item, "requestID")
  const completionSHA256 = stringField(item, "completionSHA256")
  const attemptID = stringField(attempt, "attemptID")
  const outcome = stringField(receipt, "outcome")
  const cleanupConfirmed = receipt.cleanupConfirmed
  if (!requestID) return undefined
  if (!completionSHA256) return undefined
  if (!attemptID) return undefined
  if (!outcome) return undefined
  if (typeof cleanupConfirmed !== "boolean") return undefined
  return { status: "completed", requestID, completionSHA256, attemptID, outcome, cleanupConfirmed }
}

function recordField(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function stringField(record: Record<string, unknown> | undefined, field: string) {
  const value = record?.[field]
  return typeof value === "string" ? value : undefined
}

function dockerCounter() {
  const realDocker = boundedDockerRunner()
  const state = { starts: 0 }
  const docker: DockerRunner = async (args: string[], options: DockerOptions): Promise<DockerResult> => {
    if (args[0] === "start") state.starts++
    return realDocker(args, options)
  }
  return { docker, state }
}

function lostAcknowledgementFetcher() {
  const state: { claimDropped: boolean; completionDropped: boolean; claims: ClaimAck[]; completion?: CompletionAck } = {
    claimDropped: false, completionDropped: false, claims: [],
  }
  const fetcher: WorkspaceFetcher = async request => {
    const response = await fetch(request)
    const path = new URL(request.url).pathname
    if (request.method === "POST" && path.endsWith("/claim")) await collectClaimAck(response, state)
    if (request.method === "POST" && path.endsWith("/complete")) await dropCompletionAck(response, state)
    return response
  }
  return { fetcher, state }
}

async function collectClaimAck(response: Response, state: ReturnType<typeof lostAcknowledgementFetcher>["state"]) {
  if (!response.ok) return
  const ack = claimAck(await response.clone().json())
  if (!ack) return
  state.claims.push(ack)
  if (state.claimDropped) return
  state.claimDropped = true
  await response.body?.cancel()
  throw new Error("injected loss of the first successful claim acknowledgement")
}

async function dropCompletionAck(response: Response, state: ReturnType<typeof lostAcknowledgementFetcher>["state"]) {
  if (!response.ok || state.completionDropped) return
  const ack = completionAck(await response.clone().json())
  if (!ack) return
  state.completion = ack
  state.completionDropped = true
  await response.body?.cancel()
  throw new Error("injected loss of successful completion acknowledgement")
}

async function recordedReceipt(directory: string) {
  const evidence = await oneReceipt(directory)
  return { receipt: evidence.receipt, stdout: evidence.stdout, stderr: evidence.stderr, path: evidence.path }
}

async function machineEvidence(directory: string, evidence: Awaited<ReturnType<typeof recordedReceipt>>,
  machine: import("../../../scripts/workspace-check-machine").WorkspaceCheckMachineBackend, rawClaim: unknown) {
  const claim = parseWorkspaceCheckCollectorClaim(rawClaim)
  const saved = JSON.parse(await Bun.file(join(evidence.path, "machine-result.json")).text()) as {
    identityHash: string; state: "completed" | "not_run"; startedAt: number; finishedAt: number;
    result: { vmStarted: boolean; qemuStopped: boolean; cleanupConfirmed: boolean; status: string } | null
  }
  const valid = await machine.validateReceipt({ directory: evidence.path, receipt: evidence.receipt, claim, identityHash: machine.identityHash })
  if (!valid || saved.identityHash !== machine.identityHash) throw new Error("saved VM receipt failed identity validation")
  const vmStarts = Number(saved.result?.vmStarted ?? false)
  if (saved.state === "completed" && (!saved.result || !saved.result.qemuStopped || !saved.result.cleanupConfirmed || saved.result.status !== "completed")) {
    throw new Error("saved VM run lacks QEMU stop evidence")
  }
  return { identity: JSON.parse(machine.identityJSON), startedAt: saved.startedAt, finishedAt: saved.finishedAt,
    result: saved.result, vmStarts }
}

export async function loseAcknowledgements(config: RunnerConfig, machineMode = false) {
  const machineContext = machineMode ? await createMachineContext(config.imageID) : undefined
  const { docker, state: dockerState } = dockerCounter()
  const { fetcher, state: faultState } = lostAcknowledgementFetcher()
  const runner = await runUntilLostAcknowledgement(config, docker, fetcher, machineContext?.machine)
  assertLostAcknowledgementOutcome(runner, faultState)
  return finalizeLostAcknowledgements({ config, machineMode, machineContext, dockerState, faultState, runner })
}

async function finalizeLostAcknowledgements(input: {
  config: RunnerConfig; machineMode: boolean; machineContext: Awaited<ReturnType<typeof createMachineContext>> | undefined
  dockerState: { starts: number }; faultState: ReturnType<typeof lostAcknowledgementFetcher>["state"]
  runner: Awaited<ReturnType<typeof runWorkspaceCheckRunner>> | undefined
}) {
  const { config, machineMode, machineContext, dockerState, faultState, runner } = input
  const journal = JSON.parse(await Bun.file(join(config.directory, "active.json")).text()) as Record<string, unknown>
  const claim = journal.claim as Record<string, unknown> | null
  assertLostAckJournal(journal, claim)
  const receipt = await recordedReceipt(config.directory)
  const claimRequestID = String(journal.claimRequestID), attemptID = String(claim.attemptID)
  const savedCompletion = JSON.parse(await Bun.file(join(config.directory, claimRequestID, "completion.json")).text()) as Record<string, unknown>
  assertLostAckCompletion(savedCompletion, faultState, attemptID)
  if (!expectedDockerStartCount(dockerState.starts, machineMode)) throw new Error("lost-ack Docker start count mismatch")
  assertSameClaimRetry(faultState.claims, claimRequestID, attemptID)
  let machine
  if (machineContext) machine = await machineEvidence(config.directory, receipt, machineContext.machine, claim)
  else await assertContainerRemoved(receipt.receipt.request.requestID)
  return { runner, journal: { phase: journal.phase, claimRequestID, attemptID }, claimResponses: faultState.claims,
    completionAck: faultState.completion, dockerStarts: dockerState.starts, receipt,
    ...(machine ? { vmInvocations: machineContext.invocations, vmStarts: Number(machine.result?.vmStarted ?? false), additionalVMStarts: Math.max(0, machineContext.invocations - 1), machine } : {}) }
}

function assertLostAckJournal(journal: Record<string, unknown>, claim: Record<string, unknown> | null) {
  if (journal.phase !== "receipt_ready" || !claim) throw new Error("lost-ack process did not retain its receipt-ready journal")
}
function assertLostAckCompletion(saved: Record<string, unknown>, state: ReturnType<typeof lostAcknowledgementFetcher>["state"], attemptID: string) {
  if (saved.attemptID !== attemptID || state.completion?.attemptID !== attemptID || state.completion.status !== "completed") {
    throw new Error("persisted completion acknowledgement does not match local attempt")
  }
}
function expectedDockerStartCount(count: number, machineMode: boolean) { return count === (machineMode ? 0 : 1) }

async function runUntilLostAcknowledgement(config: RunnerConfig, docker: DockerRunner, fetcher: WorkspaceFetcher,
  machine?: import("../../../scripts/workspace-check-machine").WorkspaceCheckMachineBackend) {
  const deadline = Date.now() + 150_000
  let runner: Awaited<ReturnType<typeof runWorkspaceCheckRunner>> | undefined
  while (Date.now() < deadline) {
    runner = await runWorkspaceCheckRunner({ ...config, ...(machine ? { machine } : { docker }), fetcher })
    if (runner.status !== "idle") return runner
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  return runner
}

function assertLostAcknowledgementOutcome(
  runner: Awaited<ReturnType<typeof runWorkspaceCheckRunner>> | undefined,
  state: ReturnType<typeof lostAcknowledgementFetcher>["state"],
) {
  if (!runner || runner.status !== "error") throw new Error(`lost-ack first process did not stop after the injected completed response (${runner?.status ?? "deadline"})`)
  if (!state.claimDropped || !state.completionDropped || !state.completion) throw new Error("lost-ack responses were not both injected")
}

function assertSameClaimRetry(claims: ClaimAck[], claimRequestID: string, attemptID: string) {
  if (claims.length !== 2) throw new Error("claim acknowledgement retry did not occur exactly once")
  for (const claim of claims) {
    if (claim.attemptID !== attemptID || claim.claimRequestID !== claimRequestID) throw new Error("claim acknowledgement retry changed identity")
  }
}

export async function recoverLostAcknowledgement(config: RunnerConfig, expected: { claimRequestID: string; attemptID: string }, machineMode = false) {
  const machineContext = machineMode ? await createMachineContext(config.imageID) : undefined
  const { docker, state: dockerState } = dockerCounter()
  let claimRequests = 0
  const fetcher: WorkspaceFetcher = request => {
    if (request.method === "POST" && new URL(request.url).pathname.endsWith("/claim")) claimRequests++
    return fetch(request)
  }
  const runner = await runWorkspaceCheckRunner({ ...config, ...(machineContext ? { machine: machineContext.machine } : { docker }), fetcher })
  return finalizeRecoveredAcknowledgement({ config, expected, machineContext, dockerState, claimRequests, runner })
}

async function finalizeRecoveredAcknowledgement(input: {
  config: RunnerConfig; expected: { claimRequestID: string; attemptID: string }
  machineContext: Awaited<ReturnType<typeof createMachineContext>> | undefined; dockerState: { starts: number }
  claimRequests: number; runner: Awaited<ReturnType<typeof runWorkspaceCheckRunner>>
}) {
  const { config, expected, machineContext, dockerState, claimRequests, runner } = input
  assertRecoveryRunner(runner, expected)
  if (dockerState.starts !== 0 || claimRequests !== 0) throw new Error("recovery issued another claim or Docker start")
  const directory = join(config.directory, expected.claimRequestID)
  const completed = JSON.parse(await Bun.file(join(directory, "completed.json")).text()) as Record<string, unknown>
  const evidence = await recordedReceipt(config.directory)
  const machine = machineContext ? await machineEvidence(config.directory, evidence, machineContext.machine, completed.claim) : undefined
  const active = await Bun.file(join(config.directory, "active.json")).exists()
  assertRecoveryJournal(completed, expected, active)
  return { runner, journal: { phase: completed.phase, claimRequestID: expected.claimRequestID, attemptID: expected.attemptID },
    claimRequests, dockerStarts: dockerState.starts, receipt: evidence,
    ...(machine ? { vmInvocations: machineContext?.invocations ?? 0, vmStarts: 0, additionalVMStarts: 0, machine } : {}) }
}
function assertRecoveryRunner(runner: Awaited<ReturnType<typeof runWorkspaceCheckRunner>>, expected: { attemptID: string }) {
  if (runner.status !== "completed" || runner.attemptID !== expected.attemptID || runner.executionRetried !== false) {
    throw new Error("fresh process did not recover the saved completion")
  }
}
function assertRecoveryJournal(completed: Record<string, unknown>, expected: { claimRequestID: string }, active: boolean) {
  if (completed.claimRequestID !== expected.claimRequestID || completed.phase !== "completed" || active) {
    throw new Error("fresh process did not finish and retire the same journal")
  }
}

async function pollForCompletion(options: { url: string; directory: string; collectorID: string; imageID: string; token: string; docker?: DockerRunner; machine?: import("../../../scripts/workspace-check-machine").WorkspaceCheckMachineBackend }) {
  const deadline = Date.now() + 150_000
  let runner: Awaited<ReturnType<typeof runWorkspaceCheckRunner>> | undefined
  while (Date.now() < deadline) {
    runner = await runWorkspaceCheckRunner(options)
    if (runner.status === "completed") break
    if (runner.status !== "idle") throw new Error(`local collector returned ${runner.status}`)
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  if (!runner || runner.status !== "completed") throw new Error("local collector did not observe a queued check")
  return runner
}

async function oneReceipt(directory: string) {
  const evidence = await collectEvidence(directory)
  if (evidence.length !== 1) throw new Error(`expected exactly one local check receipt; found ${evidence.length}`)
  return evidence[0] as { path: string; receipt: { request: { requestID: string } }; stdout: string; stderr: string }
}

async function assertContainerRemoved(requestID: string) {
  const containers = await boundedDockerRunner()(["container", "ls", "--all", "--filter", `label=org.aboiteau.check.request=${requestID}`, "--format", "{{.ID}}"], { timeoutMs: 10_000 })
  if (containers.exitCode !== 0 || containers.timedOut || containers.outputExceeded || containers.stdoutBytes !== 0 || containers.stdout.byteLength !== 0) {
    throw new Error("local checker container cleanup was not confirmed")
  }
}

export async function removeBase(root: string) {
  const real = resolve(root), prefix = resolve(tmpdir()) + sep
  if (!real.startsWith(prefix) || !real.includes("aboiteau-mixed-base-")) throw new Error("refusing to remove non-fixture path")
  await rm(real, { recursive: true, force: true })
}

if (import.meta.main) {
  const [mode, ...args] = Bun.argv.slice(2)
  try {
    if (mode === "identity" && args.length === 0) console.log(JSON.stringify(await getOfflineQemuIdentity("hvf")))
    else if (mode === "prepare" && args.length === 0) console.log(JSON.stringify(await prepareBase()))
    else if (mode === "child" && args.length === 3) console.log(JSON.stringify(await prepareChild(args[0], args[1], args[2])))
    else if (mode === "run" && args.length === 5) {
      const [url, directory, collectorID, imageID, token] = args
      const outcome = await runCollector({ url, directory, collectorID, imageID, token })
      console.log(JSON.stringify(outcome))
    } else if (mode === "run-machine" && args.length === 5) {
      const [url, directory, collectorID, imageID, token] = args
      console.log(JSON.stringify(await runMachineCollector({ url, directory, collectorID, imageID, token })))
    } else if (mode === "lose-ack" && args.length === 5) {
      const [url, directory, collectorID, imageID, token] = args
      console.log(JSON.stringify(await loseAcknowledgements({ url, directory, collectorID, imageID, token })))
    } else if (mode === "lose-ack-machine" && args.length === 5) {
      const [url, directory, collectorID, imageID, token] = args
      console.log(JSON.stringify(await loseAcknowledgements({ url, directory, collectorID, imageID, token }, true)))
    } else if (mode === "recover-ack" && args.length === 7) {
      const [url, directory, collectorID, imageID, token, claimRequestID, attemptID] = args
      console.log(JSON.stringify(await recoverLostAcknowledgement({ url, directory, collectorID, imageID, token }, { claimRequestID, attemptID })))
    } else if (mode === "recover-ack-machine" && args.length === 7) {
      const [url, directory, collectorID, imageID, token, claimRequestID, attemptID] = args
      console.log(JSON.stringify(await recoverLostAcknowledgement({ url, directory, collectorID, imageID, token }, { claimRequestID, attemptID }, true)))
    } else if (mode === "cleanup" && args.length === 1) await removeBase(args[0])
    else throw new Error("usage: mixed-collector.ts identity | prepare | run <url> <directory> <collector-id> <image-id> <token> | run-machine <url> <directory> <collector-id> <image-id> <token> | lose-ack <url> <directory> <collector-id> <image-id> <token> | recover-ack <url> <directory> <collector-id> <image-id> <token> <claim-request-id> <attempt-id> | cleanup <base-directory>")
  } catch (error) {
    console.error(error instanceof Error ? error.message : "mixed collector failed")
    process.exitCode = 1
  }
}
