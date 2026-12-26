import { digest } from "../conformance/contract"
import type { inventory } from "./check"
import { read, type Read } from "./discover"

type Inventory = ReturnType<typeof inventory>
type Protocol = typeof import("../acceptance.json")
type Status = "pass" | "fail" | "blocked"
type Finding = {
  criterion: string
  status: Status
  detail: string
  observed?: Record<string, string | number | boolean | null>
}

// These are immutable historical summaries, not an ingestion API for new runs.
// Pin the whole record, including failed attempts and host context. Only emit
// reviewed fields: original receipts include local paths and session identifiers.
function light(text: string, protocol: Protocol): Finding[] {
  const data: typeof import("../../../docs/evidence/hybrid-native-execution-usage-2026-12-02.json") = JSON.parse(text)
  const run = data.runs.find(row => row.name === "public-light")
  if (!run?.sample || !run.publicReadReplayEvidence) throw new Error("Missing light observations")
  const replay = run.publicReadReplayEvidence
  const starts = protocol.matchedInputs.workloadClasses.light.hybridNativeExecutorStarts
  const passed = run.sample.state === "not_started" && run.sample.starts === starts && run.sample.activeMs === 0
    && replay.replayed && replay.afterDOEvictionEffects === 1 && replay.captureRetryHeldSample.starts === starts
  return [{
    criterion: "light.starts", status: passed ? "pass" : "fail",
    observed: { rawSHA256: run.rawSHA256, starts: run.sample.starts, activeMs: run.sample.activeMs, retryStarts: replay.captureRetryHeldSample.starts },
    detail: "Local workerd public-light turn and capture retry only. Zero native charge is not total task cost.",
  }]
}

type Mixed = typeof import("../../../docs/evidence/hybrid-mixed-2026-12-02.json")
type Episode = Mixed["dedicatedVM"]["lostAcknowledgements"]

function recovered({ ackRecovery: recovery, job }: Episode) {
  return recovery.firstProcessExitedBeforeRecovery && recovery.sameAttempt && recovery.sameCompletedReceipt
    && recovery.newClaims === 0 && recovery.newVMStarts === 0 && recovery.newVMInvocations === 0
    && recovery.newDockerCheckerStarts === 0 && recovery.firstClaimResponses.length === 2
    && recovery.firstClaimResponses.every(row => row.attemptID === job.attemptID && row.claimRequestID === recovery.claimRequestID)
}

function singleJob({ machine }: Episode, starts: number) {
  return machine.vmStarts === starts && machine.additionalVMStarts === 0 && machine.qemuStopped
    && machine.cleanupConfirmed && machine.commandOutcome === "passed" && machine.commandExitCode === 0
    && machine.qemuExitCode === 0 && machine.dockerStarts === 0
}

function mixed(text: string, protocol: Protocol): Finding[] {
  const data: Mixed = JSON.parse(text)
  const episode = data.dedicatedVM.lostAcknowledgements
  const { workspace, job, machine, ackRecovery } = episode
  const starts = protocol.matchedInputs.workloadClasses.mixed.hybridNativeExecutorStarts
  const readback = workspace.editReceipts === 1 && workspace.checkedSourceAndRegressionReadBack
    && workspace.publishedRevision === job.requestID
  return [
    { criterion: "mixed.starts", status: singleJob(episode, starts) ? "pass" : "fail", detail: "Offline QEMU job, not a matched Linux host.",
      observed: { rawSHA256: episode.rawReportSHA256, accelerator: machine.accelerator, starts: machine.vmStarts, stopped: machine.qemuStopped } },
    { criterion: "mixed.ack", status: recovered(episode) ? "pass" : "fail", detail: "Collector recovery, not the full interruption matrix.",
      observed: { sameReceipt: ackRecovery.sameCompletedReceipt, newStarts: ackRecovery.newVMStarts, newClaims: ackRecovery.newClaims } },
    { criterion: "mixed.readback", status: readback ? "pass" : "fail", detail: "Checked source read-back after edit.",
      observed: { edits: workspace.editReceipts, readBack: workspace.checkedSourceAndRegressionReadBack } },
    { criterion: "mixed.spend", status: "blocked", detail: "A settlement label cannot establish one reconciled spend record." },
    { criterion: "mixed.eviction", status: "blocked", detail: data.harnessEvictionProbe.status },
  ]
}

function native(text: string): Finding[] {
  const data: typeof import("../../../docs/evidence/hybrid-native-check-2026-12-02.json") = JSON.parse(text)
  const { intent, receipt } = data.alignedChecker
  const checked = receipt.outcome === "passed" && receipt.exitCode === 0 && receipt.cleanupConfirmed
    && receipt.sourceSHA256 === intent.snapshotSHA256 && receipt.treeOID === intent.treeOID
  const observed = data.recovery.freshProcessObservedReceiptIdentical && data.recovery.startsOnObservation === 0
    && data.recovery.reusedJobID === receipt.request.requestID
  return [
    { criterion: "previousChecker", status: data.previousChecker.receipt.outcome === "failed" ? "fail" : "blocked",
      observed: { exitCode: data.previousChecker.receipt.exitCode }, detail: "Historical checker: no tests found." },
    { criterion: "alignedChecker", status: checked && observed ? "pass" : "fail",
      observed: { guest: receipt.platform, exitCode: receipt.exitCode, replayStarts: data.recovery.startsOnObservation },
      detail: "Operator-invoked Docker Desktop check and receipt inspection. Linux guest only, not an all-native arm." },
  ]
}

const sources = {
  light: ["hybrid-native-execution-usage", "96e56815aff20e00a7b42f1d256d22f36e43b395af7d79b4c56b05a4e5ae531e", light],
  mixed: ["hybrid-mixed", "b36d77b1803044636b3e8f17f7967ef055f0f92db26413e6eb11bb59692d3aaf", mixed],
  native: ["hybrid-native-check", "5554c4734b3470627fc6fd73316dc17716ae50c368f39b5b5c4adc180950784c", native],
} as const

async function inspect(key: keyof typeof sources, protocol: Protocol, load: Read) {
  const [name, expected, project] = sources[key]
  const path = `docs/evidence/${name}-2026-12-02.json`
  let text: string
  try {
    text = load(path)
  } catch {
    return { path, sha256: null, integrity: "blocked", findings: [] }
  }
  const sha256 = await digest(text)
  if (sha256 !== expected) return { path, sha256, integrity: "fail", findings: [] }
  return { path, sha256, integrity: "pass", findings: project(text, protocol) }
}

// Expand the pinned prose into obligations, never fabricated attempt rows.
// No matched manifest or authenticated per-attempt ledger exists yet.
function schedule(protocol: Protocol) {
  const arms = Object.values(protocol.arms).map(arm => arm.id)
  const classes = Object.keys(protocol.matchedInputs.workloadClasses)
  const ordinary = classes.flatMap(task => ["cold", "warm"].map(condition => `${task}.${condition}`))
  const faults = [1, 2, 3, 4].map(index => `mixed.fault.${index}`)
  const startup = ["fresh", "warm.60s", "warm.300s", "restoredCold", "emptyCache", "idleStorage.300s"]
  return arms.flatMap(arm => [...ordinary, ...faults, ...startup].map(stratum => ({
    arm, stratum, minimum: startup.includes(stratum) ? 30 : 3,
    matchedRows: 0, failures: null, status: "blocked" as const,
  })))
}

function profiles(report: Inventory) {
  return report.workflows.map(({ id, owner, mode, status, profiles }) => ({
    id, owner, mode, status, current: profiles.current, standalone: profiles.standalone,
  }))
}

export async function evidenceMatrix(report: Inventory, load: Read = read) {
  const path = report.benchmark.protocol
  const text = load(path)
  const sha256 = await digest(text)
  // Counts and fault ordinals are defined by this exact acceptance revision.
  if (sha256 !== "115f97b3bfd4f94d814f889dc982c5880022bcf60ede1f6f6930b9c461312f2a") {
    throw new Error("Review changed #468 acceptance protocol before projecting evidence")
  }
  const protocol: Protocol = JSON.parse(text)
  const [light, mixed, native] = await Promise.all([
    inspect("light", protocol, load), inspect("mixed", protocol, load), inspect("native", protocol, load),
  ])
  const gates = Object.entries(protocol.correctnessAndOperationalGates).flatMap(([scope, rules]) =>
    rules.map(rule => ({ scope, rule, status: "blocked" })))
  const invalid = [light, mixed, native].some(source => source.integrity !== "pass")
  const failed = [light, mixed, native].some(source =>
    source.findings.some(row => row.criterion !== "previousChecker" && row.status === "fail"))
  return {
    schema: "hybrid-evidence/v1", issue: report.benchmark.issue, prerequisites: [464, 466, 467],
    protocol: { path, sha256, status: protocol.status, executionEligible: protocol.executionEligible },
    local: { light, mixed, native }, sourceReviewRequired: invalid || failed,
    inventory: { issue: 482, basis: report.basis, workflows: profiles(report) },
    matched: {
      status: "blocked", reason: "No frozen paired Linux manifest or verified attempt ledger. Local summaries are ineligible.",
      allNative: "blocked", hybrid: "blocked", independentNativeQualification: "not-assessed",
      requiredManifest: protocol.reproducibilityAndEvidence,
      equivalence: protocol.matchedInputs.equivalence, ordering: protocol.matchedInputs.ordering,
      conditions: protocol.conditionsAndRepetitions, schedule: schedule(protocol),
      workloads: protocol.matchedInputs.workloadClasses,
      metrics: protocol.metrics.map(metric => ({ ...metric, value: null, status: "blocked" })),
      gates: [...gates, ...["Git metadata fixture", "Interruption", "Upgrade", "Rollback", "One reconciled spend record"]
        .map(rule => ({ scope: "integration", rule, status: "blocked" }))],
      decisions: Object.entries(protocol.decisionRules).map(([id, rule]) => ({ id, rule, status: "blocked" })),
    },
  }
}
