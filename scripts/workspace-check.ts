#!/usr/bin/env bun
import { mkdir, writeFile } from "node:fs/promises"
import { resolve, join } from "node:path"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { parseWorkspaceCheckIntent, parseWorkspaceCheckRequest, sameWorkspaceCheckRequest, type WorkspaceCheckLocalReceipt, type WorkspaceCheckRequest } from "../src/workspace-check"
import { verifyWorkspaceCheckSnapshot, WORKSPACE_CHECK_SNAPSHOT_LIMITS } from "../src/workspace-check-snapshot"
import { WORKSPACE_CHECK_EXPORT_TIMEOUT_MS } from "../src/workspace-check-stream"
import { isWorkspaceOfflineSetup, WorkspaceOfflineSetupInputError, WORKSPACE_OFFLINE_SETUP_ARGV } from "../src/workspace-offline-setup"
import {
  parseWorkspaceOfflineSetupReport, parseWorkspaceOfflineSetupReportAck,
  workspaceOfflineSetupReportSHA256, WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT,
  WORKSPACE_OFFLINE_SETUP_REPORT_MAX_BYTES,
} from "../src/workspace-offline-setup-report"
import { workspaceAPITarget, workspaceAPIRequest, type WorkspaceFetcher } from "./lib/workspace-api"
import { collectWorkspaceCheck, observeWorkspaceCheck, readLocalCheck, type DockerRunner, type Freshness } from "./workspace-check-docker"
import { readOfflineSetupEvidence } from "./workspace-offline-setup-evidence"

const USAGE = `Usage:
  bun scripts/workspace-check.ts run --url <origin> --conversation <key> \\
    --commit <full SHA> --image sha256:<local image ID> --timeout-ms <1..120000> \\
    --out <new private directory> [--binding-id <expected UUID>] [--json] -- <command> [args...]
  bun scripts/workspace-check.ts setup --url <origin> --conversation <key> \\
    --commit <full SHA> --image sha256:<local image ID> --timeout-ms <1..120000> \\
    --out <new private directory> [--binding-id <expected UUID>] [--json]
  bun scripts/workspace-check.ts report-setup --url <origin> --conversation <key> \\
    --out <existing private evidence directory> [--json]
  bun scripts/workspace-check.ts observe --out <evidence directory> [--json]

Authentication: ABOITEAU_API_TOKEN environment variable, never passed to Linux.
Report authentication: CHECK_COLLECTOR_TOKEN and CHECK_COLLECTOR_ID; reporting is explicit and never automatic.
Checks run on committed files. Setup supports only the pinned offline Bun fixture profile.
Setup runs offline. report-setup sends metadata from existing private evidence only.
Existing evidence is observed; commands are never automatically repeated.
Exit: 0 local pass, successful report or historical observation, 2 failed/stale/not-run,
3 unknown/unsettled/existing run directory, 1 request/error.`

interface CLIResult { exitCode: number; stdout: string; stderr: string }
interface CLIOptions { token?: string; collectorToken?: string; collectorID?: string; fetcher?: WorkspaceFetcher; docker?: DockerRunner; timeoutMs?: number }
const failure = (message: string): CLIResult => ({ exitCode: 1, stdout: "", stderr: message })
const legacyWorkspaceCheckAction = (action: string | undefined): action is "run" | "observe" | "setup" => action === "run" || action === "observe" || action === "setup"
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid API metadata")
  return value as Record<string, unknown>
}
function receiptExit(receipt: WorkspaceCheckLocalReceipt): number {
  if (!receipt.cleanupConfirmed || receipt.outcome === "collector_error") return 3
  return receipt.outcome === "passed" && receipt.freshness.before === "matched" && receipt.freshness.after === "matched" ? 0 : 2
}
function renderReceipt(receipt: WorkspaceCheckLocalReceipt, existing: boolean, json: boolean): CLIResult {
  const revision = receipt.request.target === "bound_base" ? "recorded base commit" : "working head commit"
  return { exitCode: receiptExit(receipt), stderr: "", stdout: json ? JSON.stringify({ existing, receipt }, null, 2) : [
    existing ? "Historical local evidence; no command was repeated or current freshness checked." : "Local operator evidence; no execution result was uploaded.",
    `Command on the ${revision} ${receipt.request.commitOID.slice(0, 12)}: ${receipt.outcome}. Cleanup confirmed: ${receipt.cleanupConfirmed}.`,
    `Point-in-time freshness before/after: ${receipt.freshness.before}/${receipt.freshness.after}.`,
    "Working-tree changes are unverified. Test/config changes were not evaluated.",
  ].join("\n") }
}

async function renderLocalEvidence(receipt: WorkspaceCheckLocalReceipt, directory: string, existing: boolean, json: boolean): Promise<CLIResult> {
  if (!isWorkspaceOfflineSetup(receipt.request.argv)) return renderReceipt(receipt, existing, json)
  const setup = await readOfflineSetupEvidence(directory, receipt)
  const exitCode = receiptExit(receipt)
  const verifiedForObservedRevision = !existing && exitCode === 0
  return { exitCode, stderr: "", stdout: json ? JSON.stringify({ existing, receipt, setup, verifiedForObservedRevision }, null, 2) : [
    verifiedForObservedRevision ? "Offline dependency install passed. Lifecycle hooks skipped." : `Offline dependency install evidence: ${receipt.outcome}. Current revision is unverified.`,
    `Profile ${setup.profile} · Bun ${setup.tool.version} · image ${receipt.request.imageID}`,
    `Commit ${receipt.request.commitOID} · tree ${receipt.treeOID}`,
    `Manifest SHA-256 ${setup.manifest.sha256} · lockfile SHA-256 ${setup.lockfile.sha256}`,
    `Artifact SHA-256 ${setup.artifactSHA256}`,
    `Cleanup confirmed: ${receipt.cleanupConfirmed}. Point-in-time freshness: ${receipt.freshness.before}/${receipt.freshness.after}.`,
    "The profile installs into a disposable environment. Workspace dependencies and project checks remain unverified.",
  ].join("\n") }
}

type CheckAPI = (path: string, extra?: Parameters<typeof workspaceAPIRequest>[2]) => ReturnType<typeof workspaceAPIRequest>
function exportedSource(value: unknown, request: WorkspaceCheckRequest, binding: WorkspaceRepositoryReceipt) {
  const intent = parseWorkspaceCheckIntent(record(value).workspaceCheck)
  if (!sameWorkspaceCheckRequest(request, intent) || intent.status !== "exported" || !intent.source || JSON.stringify(intent.binding) !== JSON.stringify(binding)) throw new Error("Intent identity mismatch")
  return intent.source
}

async function readCommittedCheckSource(api: CheckAPI, request: WorkspaceCheckRequest, binding: WorkspaceRepositoryReceipt) {
  const intent = await api("checks", { method: "POST", body: request, timeoutMs: WORKSPACE_CHECK_EXPORT_TIMEOUT_MS })
  if (intent.status !== 200 && intent.status !== 201) throw new Error("Intent unavailable")
  const expected = exportedSource(intent.value, request, binding)
  const source = await api("checks/" + request.requestID + "/source", { maxBytes: WORKSPACE_CHECK_SNAPSHOT_LIMITS.wireBytes, timeoutMs: WORKSPACE_CHECK_EXPORT_TIMEOUT_MS })
  if (source.status !== 200) throw new Error("Source unavailable")
  const snapshot = await verifyWorkspaceCheckSnapshot(source.value)
  if (snapshot.commit !== request.commitOID || snapshot.tree !== expected.treeOID || snapshot.snapshotSHA256 !== expected.sourceSHA256 || JSON.stringify(snapshot.workspaceRepository) !== JSON.stringify(binding)) throw new Error("Source identity mismatch")
  return snapshot
}

async function reportOfflineSetup(args: string[], options: CLIOptions): Promise<CLIResult> {
  const parsed = parseSetupReportArgs(args)
  if (!parsed) return failure("Use report-setup with --url, --conversation, --out and optional --json.")
  const collectorToken = options.collectorToken ?? process.env.CHECK_COLLECTOR_TOKEN
  const collectorID = options.collectorID ?? process.env.CHECK_COLLECTOR_ID
  if (!collectorToken || !collectorID) return failure("Offline setup reporting requires CHECK_COLLECTOR_TOKEN and CHECK_COLLECTOR_ID.")
  let target: ReturnType<typeof workspaceAPITarget>
  try {
    target = workspaceAPITarget(parsed.origin, parsed.conversation, collectorToken)
    target.url.pathname = `/api/check-collector/conversations/${encodeURIComponent(parsed.conversation)}/`
  } catch { return failure("Use an authenticated HTTPS origin (or HTTP loopback), a valid conversation and an existing evidence directory.") }
  let report: ReturnType<typeof parseWorkspaceOfflineSetupReport>
  try { report = await readSetupReport(parsed.directory, collectorID) }
  catch { return failure("Local setup evidence is invalid or unavailable. No report was sent.") }
  return deliverSetupReport(target, report, parsed.json, options)
}

interface SetupReportArguments { origin: string; conversation: string; directory: string; json: boolean }
function consumeReportArgument(args: string[], index: number, values: Map<string, string>, json: boolean) {
  const flag = args[index] ?? ""
  if (flag === "--json") return json ? undefined : { nextIndex: index + 1, json: true }
  const value = args[index + 1]
  if (!["--url", "--conversation", "--out"].includes(flag) || values.has(flag) || !value || value.startsWith("--")) return undefined
  values.set(flag, value)
  return { nextIndex: index + 2, json }
}

function parseSetupReportArgs(args: string[]): SetupReportArguments | undefined {
  const values = new Map<string, string>()
  let json = false
  for (let index = 0; index < args.length;) {
    const consumed = consumeReportArgument(args, index, values, json)
    if (!consumed) return undefined
    index = consumed.nextIndex; json = consumed.json
  }
  const origin = values.get("--url"), conversation = values.get("--conversation"), out = values.get("--out")
  return origin && conversation && out ? { origin, conversation, directory: resolve(out), json } : undefined
}

async function readSetupReport(directory: string, collectorID: string): Promise<ReturnType<typeof parseWorkspaceOfflineSetupReport>> {
  const saved = await readLocalCheck(directory)
  if (!saved.receipt) throw new Error("No retained receipt")
  const setup = await readOfflineSetupEvidence(directory, saved.receipt)
  return parseWorkspaceOfflineSetupReport({ collectorID, receipt: saved.receipt, setup })
}

async function deliverSetupReport(target: ReturnType<typeof workspaceAPITarget>, report: ReturnType<typeof parseWorkspaceOfflineSetupReport>, json: boolean, options: CLIOptions): Promise<CLIResult> {
  const body = JSON.stringify(report)
  if (new TextEncoder().encode(body).byteLength > WORKSPACE_OFFLINE_SETUP_REPORT_MAX_BYTES) return failure("The validated setup report exceeds the transport limit. No report was sent.")
  const response = await sendSetupReport(target, report, options).catch(() => undefined)
  if (!response) return failure("Setup report delivery failed or timed out. The local evidence remains unchanged.")
  const statusError = reportStatusError(response.status)
  if (statusError) return failure(statusError)
  try {
    const ack = verifyReportAcknowledgement(response.value, report)
    return { exitCode: 0, stderr: "", stdout: json ? JSON.stringify({ reported: true, ack }, null, 2) : `Setup evidence reported for request ${ack.requestID} at ${ack.reportedAt}.` }
  } catch {
    return failure("The server acknowledgement was invalid. The local evidence remains unchanged.")
  }
}

async function sendSetupReport(target: ReturnType<typeof workspaceAPITarget>, report: ReturnType<typeof parseWorkspaceOfflineSetupReport>, options: CLIOptions) {
  return workspaceAPIRequest(target, WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT, {
    method: "POST", body: report, fetcher: options.fetcher,
    timeoutMs: options.timeoutMs ?? WORKSPACE_CHECK_EXPORT_TIMEOUT_MS, maxBytes: WORKSPACE_OFFLINE_SETUP_REPORT_MAX_BYTES,
  })
}

function reportStatusError(status: number): string | undefined {
  if (status === 401) return "Collector authentication failed. Check CHECK_COLLECTOR_TOKEN."
  if (status === 403) return "The configured collector is not permitted to report this setup receipt."
  if (status === 409) return "The report did not match retained workspace evidence."
  if (status === 200 || status === 201) return undefined
  return `Setup report was refused (HTTP ${status}).`
}

function verifyReportAcknowledgement(value: unknown, report: ReturnType<typeof parseWorkspaceOfflineSetupReport>) {
  const ack = parseWorkspaceOfflineSetupReportAck(value)
  if (ack.requestID !== report.receipt.request.requestID || ack.reportSHA256 !== workspaceOfflineSetupReportSHA256(report)) throw new Error("Acknowledgement mismatch")
  return ack
}

export async function runWorkspaceCheck(args: string[], options: CLIOptions = {}): Promise<CLIResult> {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return { exitCode: 0, stdout: USAGE, stderr: "" }
  const action = args[0]
  if (action === "report-setup") return reportOfflineSetup(args.slice(1), options)
  if (!legacyWorkspaceCheckAction(action)) return failure(USAGE)
  const values = new Map<string, string>()
  let json = false, argv: string[] = action === "setup" ? [...WORKSPACE_OFFLINE_SETUP_ARGV] : []
  for (let index = 1; index < args.length; index++) {
    const flag = args[index]
    if (flag === "--" && action === "run") { argv = args.slice(index + 1); break }
    if (flag === "--json" && !json) { json = true; continue }
    const allowed = action === "observe" ? ["--out"] : ["--url", "--conversation", "--commit", "--image", "--timeout-ms", "--out", "--binding-id"]
    if (!allowed.includes(flag) || values.has(flag) || !args[index + 1] || args[index + 1].startsWith("--")) return failure(USAGE)
    values.set(flag, args[++index])
  }
  if (action === "run" && isWorkspaceOfflineSetup(argv)) return failure("Use the explicit setup command to approve the offline fixture installation.")
  if (!values.get("--out")) return failure(USAGE)
  const directory = resolve(values.get("--out")!)
  if (action === "observe") {
    try {
      const value = await observeWorkspaceCheck(directory, options.docker)
      const result = record(value)
      if (result.receipt) return await renderLocalEvidence(result.receipt as WorkspaceCheckLocalReceipt, directory, true, json)
      return { exitCode: 3, stdout: JSON.stringify(value, null, 2), stderr: "" }
    } catch { return failure("Local evidence is missing, unsafe or invalid. No command was repeated.") }
  }
  // Validate all caller data before creating files, authenticating or using Docker.
  let target: ReturnType<typeof workspaceAPITarget>
  let initial: ReturnType<typeof parseWorkspaceCheckRequest>
  try {
    target = workspaceAPITarget(values.get("--url"), values.get("--conversation"), options.token ?? process.env.ABOITEAU_API_TOKEN)
    if (!/^[1-9][0-9]{0,5}$/.test(values.get("--timeout-ms") ?? "")) throw new Error()
    initial = parseWorkspaceCheckRequest({ requestID: crypto.randomUUID(), expectedBindingID: values.get("--binding-id") ?? "11111111-1111-4111-8111-111111111111", commitOID: values.get("--commit"), imageID: values.get("--image"), timeoutMs: Number(values.get("--timeout-ms")), argv })
  } catch { return failure("Use an authenticated HTTPS origin (or HTTP loopback), a valid conversation, full commit, pinned image ID, bounded timeout and explicit argv.") }
  try {
    try { await mkdir(directory, { mode: 0o700 }) }
    catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") throw error
      const previous = await readLocalCheck(directory)
      if (previous.receipt) return { ...await renderLocalEvidence(previous.receipt, directory, true, json), exitCode: 3 }
      return { exitCode: 3, stdout: json ? JSON.stringify({ status: "unknown", executionRetried: false }) : "Existing evidence is unresolved. Use observe; no command was repeated.", stderr: "" }
    }
    const api = (path: string, extra: Parameters<typeof workspaceAPIRequest>[2] = {}) => workspaceAPIRequest(target, path, { fetcher: options.fetcher, timeoutMs: options.timeoutMs, ...extra })
    const bindingResponse = await api("repository")
    if (bindingResponse.status !== 200) throw new Error("Binding unavailable")
    const binding = parseWorkspaceRepositoryReceipt(record(bindingResponse.value).workspaceRepository)
    if (values.has("--binding-id") && binding.bindingID !== initial.expectedBindingID) throw new Error("Binding mismatch")
    const request = parseWorkspaceCheckRequest({ ...initial, expectedBindingID: binding.bindingID })
    // Retain request identity before the first possibly lost server acknowledgement.
    await writeFile(join(directory, "request.json"), JSON.stringify({ request, binding }, null, 2) + "\n", { flag: "wx", mode: 0o600 })
    const snapshot = await readCommittedCheckSource(api, request, binding)
    const freshness = async (): Promise<Freshness> => {
      try {
        const response = await api("checks/" + request.requestID + "/freshness")
        if (response.status !== 200) return "unknown"
        const value = record(response.value)
        if (value.requestID !== request.requestID || value.expectedBindingID !== request.expectedBindingID || value.commitOID !== request.commitOID || value.mode !== "committed_only" || value.worktreeChanges !== "unverified" || value.checksNotRun !== true) return "unknown"
        if (value.status === "stale") return "stale"
        return value.status === "current" && value.observedCommitOID === request.commitOID && value.observedTreeOID === snapshot.tree ? "matched" : "unknown"
      } catch { return "unknown" }
    }
    const receipt = await collectWorkspaceCheck({ directory, request, snapshot, before: await freshness(), after: freshness,
      docker: options.docker, allowOfflineSetup: action === "setup" ? true : undefined })
    return await renderLocalEvidence(receipt, directory, false, json)
  } catch (error) {
    if (error instanceof WorkspaceOfflineSetupInputError) return failure("Offline setup requires a committed manifest and lockfile for the supported Bun fixture profile.")
    return failure("Workspace check preparation or collection failed. Retain the evidence directory; execution is not automatically retried. No result was uploaded.")
  }
}

if (import.meta.main) {
  const result = await runWorkspaceCheck(process.argv.slice(2))
  if (result.stdout) console.log(result.stdout)
  if (result.stderr) console.error(result.stderr)
  process.exitCode = result.exitCode
}
