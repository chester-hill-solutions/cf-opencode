#!/usr/bin/env bun
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, mkdir, open, writeFile, type FileHandle } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseWorkspaceCheckIntent, parseWorkspaceCheckRequest, sameWorkspaceCheckRequest, type WorkspaceCheckIntent, type WorkspaceCheckRequest } from "../src/workspace-check"
import { verifyWorkspaceCheckSnapshot, workspaceCheckObjectOID, WORKSPACE_CHECK_SNAPSHOT_LIMITS } from "../src/workspace-check-snapshot"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { workspaceProjectSetupInputs } from "../src/workspace-project-setup"
import {
  parseWorkspaceProjectSetupApproval, parseWorkspaceProjectSetupReport, parseWorkspaceProjectSetupWorkReceipt,
  sameProjectSetupInventory, workspaceProjectSetupApprovalSHA256, workspaceProjectSetupArgv,
  workspaceProjectSetupInventory, workspaceProjectSetupReportSHA256, WORKSPACE_PROJECT_SETUP_INTENTS_SEGMENT,
  WORKSPACE_PROJECT_SETUP_REPORTS_SEGMENT, WORKSPACE_PROJECT_SETUP_REPORT_MAX_BYTES, WORKSPACE_PROJECT_SETUP_TIMEOUT_MS,
  type WorkspaceProjectSetupApproval, type WorkspaceProjectSetupReport, type WorkspaceProjectSetupWorkReceipt,
} from "../src/workspace-project-setup-report"
import { parseWorkspaceOfflineSetupReportAck } from "../src/workspace-offline-setup-report"
import { workspaceAPITarget, workspaceAPIRequest, type WorkspaceFetcher, type WorkspaceAPITarget } from "./lib/workspace-api"
import { projectSetupFrame, readProjectSetupProfileFile, withProjectSetupCache } from "./workspace-project-setup-source"
import { runProjectSetupDocker, type ProjectSetupEvidence } from "./workspace-project-setup-docker"
import { runDocker, type DockerRunner } from "./workspace-check-docker"

const FAILURE = "Work project setup could not be verified or collected. No command was automatically repeated."
const REPORT_FAILURE = "Work setup evidence is invalid or report delivery failed. The local evidence remains unchanged."
const USAGE = `Usage:
  bun scripts/workspace-project-setup-work.ts run-work --url ORIGIN --conversation KEY --binding-id UUID --profile APPROVAL.json --cache SEAL.pack --out NEW_DIR [--json]
  bun scripts/workspace-project-setup-work.ts report-work --url ORIGIN --conversation KEY --out DIR [--json]

Run and report are explicit. Reporting reuses existing private evidence and never reruns setup.`

interface CLIResult { exitCode: number; stdout: string; stderr: string }
export interface WorkCLIOptions {
  apiToken?: string; operatorToken?: string; collectorToken?: string; collectorID?: string; fetcher?: WorkspaceFetcher; docker?: DockerRunner; timeoutMs?: number
}
const failure = (message = FAILURE): CLIResult => ({ exitCode: 1, stdout: "", stderr: message })
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid response")
  return value as Record<string, unknown>
}
function canonical(value: unknown): string { return JSON.stringify(value) }
function sha(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex") }
function bytesSHA(value: Uint8Array): string { return createHash("sha256").update(value).digest("hex") }

type Mode = "run-work" | "report-work"
interface CommonCLIArgs { origin: string; conversation: string; out: string; json: boolean }
interface RunWorkArgs extends CommonCLIArgs { mode: "run-work"; bindingID: string; profile: string; cache: string }
interface ReportWorkArgs extends CommonCLIArgs { mode: "report-work" }
type ParsedArgs = RunWorkArgs | ReportWorkArgs
function consumeCLIArgument(args: string[], index: number, values: Map<string, string>, json: boolean) {
  const flag = args[index]
  if (flag === "--json") return json ? undefined : { index: index + 1, json: true }
  if (!flag || !["--url", "--conversation", "--binding-id", "--profile", "--cache", "--out"].includes(flag) || values.has(flag)) return undefined
  const value = args[index + 1]
  if (!value || value.startsWith("--")) return undefined
  values.set(flag, value)
  return { index: index + 2, json }
}
function parseArgs(args: string[]): ParsedArgs {
  const [mode, ...rest] = args
  if (mode !== "run-work" && mode !== "report-work") throw new Error(USAGE)
  const values = new Map<string, string>()
  let json = false
  for (let index = 0; index < rest.length;) {
    const consumed = consumeCLIArgument(rest, index, values, json)
    if (!consumed) throw new Error(USAGE)
    index = consumed.index; json = consumed.json
  }
  return finishArgs(mode, values, json)
}

function finishArgs(mode: Mode, values: Map<string, string>, json: boolean): ParsedArgs {
  const origin = values.get("--url"), conversation = values.get("--conversation"), out = values.get("--out")
  if (!origin || !conversation || !out) throw new Error(USAGE)
  return buildModeArgs(mode, { origin, conversation, out: resolve(out), json }, values)
}

function buildModeArgs(mode: Mode, common: CommonCLIArgs, values: Map<string, string>): ParsedArgs {
  const bindingID = values.get("--binding-id"), profile = values.get("--profile"), cache = values.get("--cache")
  if (mode === "run-work") {
    if (!bindingID || !profile || !cache) throw new Error(USAGE)
    return { ...common, mode, bindingID, profile, cache }
  }
  if (bindingID || profile || cache) throw new Error(USAGE)
  return { ...common, mode }
}

function apiFor(target: WorkspaceAPITarget, options: WorkCLIOptions) {
  return (path: string, config: Parameters<typeof workspaceAPIRequest>[2] = {}) => workspaceAPIRequest(target, path, {
    fetcher: options.fetcher, timeoutMs: options.timeoutMs, ...config,
  })
}

async function privateJSON(path: string, maxBytes: number): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size < 1 || info.size > maxBytes) throw new Error("Invalid private evidence")
    const bytes = await file.readFile()
    if (bytes.byteLength !== info.size || bytes.byteLength > maxBytes) throw new Error("Invalid private evidence")
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown
  } finally { await file.close() }
}

async function fileDigest(path: string, value: unknown): Promise<void> {
  const observed = await privateJSON(path, 16 * 1024)
  const checksum = record(observed)
  if (Object.keys(checksum).length !== 1 || checksum.sha256 !== sha(value)) throw new Error("Local receipt checksum mismatch")
}

async function verifyPrivateDirectory(directory: string): Promise<void> {
  const info = await lstat(directory)
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) throw new Error("Evidence directory is not private")
}

async function readApproval(path: string): Promise<WorkspaceProjectSetupApproval> {
  return parseWorkspaceProjectSetupApproval(await readProjectSetupProfileFile(path))
}

async function readSnapshot(path: string) {
  const raw = await privateJSON(path, WORKSPACE_CHECK_SNAPSHOT_LIMITS.wireBytes)
  return verifyWorkspaceCheckSnapshot(raw)
}

function sameBinding(left: WorkspaceRepositoryReceipt, right: WorkspaceRepositoryReceipt): boolean {
  return canonical(left) === canonical(right)
}

function validateSnapshotIdentity(snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>, approval: WorkspaceProjectSetupApproval, binding: WorkspaceRepositoryReceipt): void {
  const { profile, inputs: pinned } = approval, { source } = profile
  if (!sameBinding(snapshot.workspaceRepository, binding) || binding.repository !== source.repository || snapshot.commit !== source.commit || snapshot.tree !== source.tree) throw new Error("Pinned snapshot identity mismatch")
  if (pinned.manifestOID.length !== snapshot.commit.length || pinned.lockfileOID.length !== snapshot.commit.length) throw new Error("Pinned input algorithm mismatch")
}

async function validateSnapshotInputs(snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>, approval: WorkspaceProjectSetupApproval) {
  const { profile, inputs: pinned } = approval, { source } = profile
  const { manifestBytes, lockBytes } = findSnapshotInputs(snapshot)
  const algorithm = snapshot.commit.length === 40 ? "SHA-1" : "SHA-256"
  const [manifestOID, lockfileOID] = await Promise.all([workspaceCheckObjectOID("blob", manifestBytes, algorithm), workspaceCheckObjectOID("blob", lockBytes, algorithm)])
  if (manifestOID !== pinned.manifestOID || lockfileOID !== pinned.lockfileOID ||
    bytesSHA(manifestBytes) !== source.manifestSHA256 || bytesSHA(lockBytes) !== source.lockfileSHA256) throw new Error("Pinned source input mismatch")
  const decodeText = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  const derived = workspaceProjectSetupInputs(profile, decodeText(manifestBytes), decodeText(lockBytes))
  const observedInventory = workspaceProjectSetupInventory(derived.packages)
  if (!sameProjectSetupInventory(approval.inventory, observedInventory)) throw new Error("Pinned package inventory mismatch")
  return { manifest: decodeText(manifestBytes), lockfile: decodeText(lockBytes), packages: derived.packages, inventory: observedInventory }
}

function findSnapshotInputs(snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>): { manifestBytes: Buffer; lockBytes: Buffer } {
  const manifest = snapshot.files.find(file => file.path === "package.json"), lockfile = snapshot.files.find(file => file.path === "bun.lock")
  if (!manifest || !lockfile || manifest.mode !== "100644" || lockfile.mode !== "100644") throw new Error("Pinned inputs missing")
  return { manifestBytes: Buffer.from(manifest.contentBase64, "base64"), lockBytes: Buffer.from(lockfile.contentBase64, "base64") }
}

async function validateSnapshot(snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>, approval: WorkspaceProjectSetupApproval, binding: WorkspaceRepositoryReceipt) {
  validateSnapshotIdentity(snapshot, approval, binding)
  return validateSnapshotInputs(snapshot, approval)
}

function parseIntent(value: unknown, request: WorkspaceCheckRequest, binding: WorkspaceRepositoryReceipt): WorkspaceCheckIntent & { source: NonNullable<WorkspaceCheckIntent["source"]> } {
  const intent = parseWorkspaceCheckIntent(record(value).workspaceCheck)
  if (!sameWorkspaceCheckRequest(request, intent) || intent.status !== "exported" || !intent.source || !sameBinding(intent.binding, binding)) throw new Error("Intent mismatch")
  return { ...intent, source: intent.source }
}

async function readServerSnapshot(api: ReturnType<typeof apiFor>, request: WorkspaceCheckRequest, binding: WorkspaceRepositoryReceipt) {
  const response = await api("checks/" + request.requestID + "/source", { maxBytes: WORKSPACE_CHECK_SNAPSHOT_LIMITS.wireBytes })
  if (response.status !== 200) throw new Error("Snapshot unavailable")
  const snapshot = await verifyWorkspaceCheckSnapshot(response.value)
  if (snapshot.commit !== request.commitOID || snapshot.snapshotSHA256 === "" || !sameBinding(snapshot.workspaceRepository, binding)) throw new Error("Snapshot mismatch")
  return snapshot
}

function matchesFreshnessIdentity(value: Record<string, unknown>, request: WorkspaceCheckRequest): boolean {
  return value.requestID === request.requestID && value.expectedBindingID === request.expectedBindingID && value.commitOID === request.commitOID &&
    value.mode === "committed_only" && value.worktreeChanges === "unverified" && value.checksNotRun === true && value.target === undefined
}

function freshnessStatus(value: Record<string, unknown>, request: WorkspaceCheckRequest, tree: string): "matched" | "stale" | "unknown" {
  if (value.status === "stale") return "stale"
  return value.status === "current" && value.observedCommitOID === request.commitOID && value.observedTreeOID === tree ? "matched" : "unknown"
}

async function freshness(api: ReturnType<typeof apiFor>, request: WorkspaceCheckRequest, tree: string): Promise<"matched" | "stale" | "unknown"> {
  try {
    const response = await api("checks/" + request.requestID + "/freshness")
    if (response.status !== 200) return "unknown"
    const value = record(response.value)
    return matchesFreshnessIdentity(value, request) ? freshnessStatus(value, request, tree) : "unknown"
  } catch { return "unknown" }
}

function requestFor(approval: WorkspaceProjectSetupApproval, bindingID: string, requestID: string): WorkspaceCheckRequest {
  const { profile } = approval
  return parseWorkspaceCheckRequest({ requestID, expectedBindingID: bindingID, commitOID: profile.source.commit,
    argv: workspaceProjectSetupArgv(workspaceProjectSetupApprovalSHA256(approval)), imageID: profile.checker.imageID, timeoutMs: WORKSPACE_PROJECT_SETUP_TIMEOUT_MS })
}

async function writePrivate(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 })
}

function makeReceipt(input: {
  requestID: string; approvalSHA256: string; binding: WorkspaceRepositoryReceipt; snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>;
  before: WorkspaceProjectSetupWorkReceipt["freshness"]["before"]; after: WorkspaceProjectSetupWorkReceipt["freshness"]["after"];
  startedAt: number; evidence?: ProjectSetupEvidence; inventory: WorkspaceProjectSetupWorkReceipt["inventory"];
}): WorkspaceProjectSetupWorkReceipt {
  const evidence = input.evidence ?? { startedAt: input.startedAt, finishedAt: Date.now(), outcome: "not_run" as const,
    exitCode: null, cleanupConfirmed: true }
  return parseWorkspaceProjectSetupWorkReceipt({ requestID: input.requestID, approvalSHA256: input.approvalSHA256, binding: input.binding,
    commitOID: input.snapshot.commit, treeOID: input.snapshot.tree, sourceSHA256: input.snapshot.snapshotSHA256,
    startedAt: evidence.startedAt, finishedAt: evidence.finishedAt,
    outcome: evidence.outcome, exitCode: evidence.exitCode, cleanupConfirmed: evidence.cleanupConfirmed,
    freshness: { before: input.before, after: input.after }, inventory: input.inventory })
}

async function runWithApproval(options: RunWorkArgs, cli: WorkCLIOptions): Promise<CLIResult> {
  let target: WorkspaceAPITarget
  let intentApi: ReturnType<typeof apiFor>
  let approval: WorkspaceProjectSetupApproval
  try {
    target = workspaceAPITarget(options.origin, options.conversation, cli.apiToken ?? process.env.ABOITEAU_API_KEY)
    const operatorTarget = workspaceAPITarget(options.origin, options.conversation, cli.operatorToken ?? process.env.OPERATOR_TOKEN)
    intentApi = apiFor(operatorTarget, cli)
    approval = await readApproval(options.profile)
    if (approval.profile.source.commit.length !== approval.inputs.manifestOID.length || !/^[0-9a-f-]{36}$/.test(options.bindingID)) throw new Error("Invalid approval")
  } catch { return failure("Use a valid tenant API token, operator token, bound workspace, approval, cache and new private output directory.") }
  try {
    await mkdir(options.out, { mode: 0o700 })
    return await runWithProjectCache({ options, cli, target, intentApi, approval })
  }
  catch { return failure() }
}

async function runWithProjectCache(input: { options: RunWorkArgs; cli: WorkCLIOptions; target: WorkspaceAPITarget; intentApi: ReturnType<typeof apiFor>; approval: WorkspaceProjectSetupApproval }): Promise<CLIResult> {
  const { options, cli, target, intentApi, approval } = input
  return withProjectSetupCache(options.cache, approval.profile.cache, cacheHandle => executeWorkSetup({ options, cli, target, intentApi, approval, cacheHandle }))
}

async function executeWorkSetup(input: { options: RunWorkArgs; cli: WorkCLIOptions; target: WorkspaceAPITarget; intentApi: ReturnType<typeof apiFor>; approval: WorkspaceProjectSetupApproval; cacheHandle: FileHandle }): Promise<CLIResult> {
  const { options, cli, target, intentApi, approval, cacheHandle } = input
  const api = apiFor(target, cli), directory = options.out
  const binding = await loadRequestedBinding(api, options.bindingID, approval)
  const requestID = crypto.randomUUID(), approvalSHA256 = workspaceProjectSetupApprovalSHA256(approval), startedAt = Date.now()
  const request = requestFor(approval, binding.bindingID, requestID)
  await writePrivate(directory + "/approval.json", approval)
  await writePrivate(directory + "/request.json", { request, approvalSHA256, binding })
  const { snapshot, checked } = await requestAndVerifySnapshot({ api, intentApi, request, binding, approval })
  await writePrivate(join(directory, "snapshot.json"), JSON.parse(snapshot.canonicalJSON))
  const run = await runSetupWhenCurrent({ api, request, snapshot, approval, checked, cacheHandle, docker: cli.docker ?? runDocker, directory })
  const receipt = makeReceipt({ requestID, approvalSHA256, binding, snapshot, before: run.before, after: run.after, startedAt, evidence: run.evidence, inventory: run.inventory })
  await saveReceipt(directory, receipt)
  return renderRunResult(receipt, options.json)
}

async function loadRequestedBinding(api: ReturnType<typeof apiFor>, bindingID: string, approval: WorkspaceProjectSetupApproval): Promise<WorkspaceRepositoryReceipt> {
  const response = await api("repository")
  if (response.status !== 200) throw new Error("Binding unavailable")
  const binding = parseWorkspaceRepositoryReceipt(record(response.value).workspaceRepository)
  if (binding.bindingID !== bindingID || binding.repository !== approval.profile.source.repository) throw new Error("Binding mismatch")
  return binding
}

async function requestAndVerifySnapshot(input: { api: ReturnType<typeof apiFor>; intentApi: ReturnType<typeof apiFor>; request: WorkspaceCheckRequest;
  binding: WorkspaceRepositoryReceipt; approval: WorkspaceProjectSetupApproval }) {
  const { api, intentApi, request, binding, approval } = input
  const approvalSHA256 = workspaceProjectSetupApprovalSHA256(approval)
  const response = await intentApi(WORKSPACE_PROJECT_SETUP_INTENTS_SEGMENT, { method: "POST",
    body: { requestID: request.requestID, expectedBindingID: binding.bindingID, approvalSHA256 }, timeoutMs: WORKSPACE_PROJECT_SETUP_TIMEOUT_MS })
  if (response.status !== 200 && response.status !== 201) throw new Error("Intent unavailable")
  const intent = parseIntent(response.value, request, binding)
  const snapshot = await readServerSnapshot(api, request, binding)
  if (snapshot.tree !== intent.source.treeOID || snapshot.snapshotSHA256 !== intent.source.sourceSHA256) throw new Error("Snapshot does not match intent")
  const checked = await validateSnapshot(snapshot, approval, binding)
  return { snapshot, checked }
}

async function runSetupWhenCurrent(input: { api: ReturnType<typeof apiFor>; request: WorkspaceCheckRequest; snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>;
  approval: WorkspaceProjectSetupApproval; checked: Awaited<ReturnType<typeof validateSnapshot>>; cacheHandle: FileHandle; docker: DockerRunner; directory: string }) {
  const before = await freshness(input.api, input.request, input.snapshot.tree)
  let evidence: ProjectSetupEvidence | undefined, inventory: WorkspaceProjectSetupWorkReceipt["inventory"] = null
  if (before === "matched") {
    const stream = projectSetupFrame({ profile: input.approval.profile, manifest: input.checked.manifest, lockfile: input.checked.lockfile }, input.cacheHandle)
    evidence = await runProjectSetupDocker({ docker: input.docker, out: input.directory, profile: input.approval.profile,
      stream, packages: input.checked.packages, timeoutMs: WORKSPACE_PROJECT_SETUP_TIMEOUT_MS })
    if (evidence.outcome === "passed") inventory = input.checked.inventory
  }
  const after = await freshness(input.api, input.request, input.snapshot.tree)
  return { before, after, evidence, inventory }
}

async function saveReceipt(directory: string, receipt: WorkspaceProjectSetupWorkReceipt): Promise<void> {
  await writePrivate(join(directory, "receipt.json"), receipt)
  await writePrivate(join(directory, "receipt-sha256.json"), { sha256: sha(receipt) })
}

function renderRunResult(receipt: WorkspaceProjectSetupWorkReceipt, json: boolean): CLIResult {
  const success = receipt.outcome === "passed" && receipt.freshness.before === "matched" && receipt.freshness.after === "matched"
  return { exitCode: success ? 0 : 2, stdout: json ? JSON.stringify({ receipt }, null, 2) :
    `Work setup ${receipt.outcome}; cleanup confirmed: ${receipt.cleanupConfirmed}; freshness: ${receipt.freshness.before}/${receipt.freshness.after}.`, stderr: "" }
}

async function readWorkEvidence(directory: string): Promise<{ approval: WorkspaceProjectSetupApproval; receipt: WorkspaceProjectSetupWorkReceipt }> {
  await verifyPrivateDirectory(directory)
  const approval = parseWorkspaceProjectSetupApproval(await privateJSON(join(directory, "approval.json"), 16 * 1024))
  const receipt = parseWorkspaceProjectSetupWorkReceipt(await privateJSON(join(directory, "receipt.json"), 16 * 1024))
  await fileDigest(join(directory, "receipt-sha256.json"), receipt)
  const snapshot = await readSnapshot(join(directory, "snapshot.json"))
  const requestValue = record(await privateJSON(join(directory, "request.json"), 16 * 1024))
  const request = parseWorkspaceCheckRequest(requestValue.request)
  assertEvidenceMatches({ approval, receipt, snapshot, request, requestValue })
  await validateSnapshot(snapshot, approval, receipt.binding)
  return { approval, receipt }
}

function assertRequestEvidence(approval: WorkspaceProjectSetupApproval, receipt: WorkspaceProjectSetupWorkReceipt,
  request: WorkspaceCheckRequest, requestValue: Record<string, unknown>): void {
  if (request.requestID !== receipt.requestID || request.expectedBindingID !== receipt.binding.bindingID ||
    request.commitOID !== receipt.commitOID || request.argv.join("\0") !== workspaceProjectSetupArgv(receipt.approvalSHA256).join("\0") ||
    request.imageID !== approval.profile.checker.imageID || request.timeoutMs !== WORKSPACE_PROJECT_SETUP_TIMEOUT_MS || requestValue.approvalSHA256 !== receipt.approvalSHA256 ||
    receipt.approvalSHA256 !== workspaceProjectSetupApprovalSHA256(approval)) throw new Error("Request evidence mismatch")
  if (!sameWorkspaceCheckRequest(request, requestFor(approval, receipt.binding.bindingID, receipt.requestID))) throw new Error("Request mismatch")
}

function assertEvidenceMatches(input: { approval: WorkspaceProjectSetupApproval; receipt: WorkspaceProjectSetupWorkReceipt;
  snapshot: Awaited<ReturnType<typeof verifyWorkspaceCheckSnapshot>>; request: WorkspaceCheckRequest; requestValue: Record<string, unknown> }): void {
  assertRequestEvidence(input.approval, input.receipt, input.request, input.requestValue)
  if (input.snapshot.snapshotSHA256 !== input.receipt.sourceSHA256 || input.snapshot.commit !== input.receipt.commitOID ||
    input.snapshot.tree !== input.receipt.treeOID || !sameBinding(input.snapshot.workspaceRepository, input.receipt.binding)) throw new Error("Snapshot evidence mismatch")
}

function reportTarget(options: ReportWorkArgs, token: string): WorkspaceAPITarget {
  const target = workspaceAPITarget(options.origin, options.conversation, token)
  target.url.pathname = `/api/check-collector/conversations/${encodeURIComponent(options.conversation)}/`
  return target
}

function reportStatusMessage(status: number): string | undefined {
  if (status === 401) return "Collector authentication failed. Check CHECK_COLLECTOR_TOKEN."
  if (status === 403) return "The configured collector is not permitted to report this Work setup receipt."
  if (status === 409) return "The report did not match retained Work setup evidence."
  return status === 200 || status === 201 ? undefined : `Work setup report was refused (HTTP ${status}).`
}

async function sendWorkReport(target: WorkspaceAPITarget, report: WorkspaceProjectSetupReport, cli: WorkCLIOptions) {
  return workspaceAPIRequest(target, WORKSPACE_PROJECT_SETUP_REPORTS_SEGMENT, { method: "POST", body: report, fetcher: cli.fetcher,
    timeoutMs: cli.timeoutMs, maxBytes: WORKSPACE_PROJECT_SETUP_REPORT_MAX_BYTES })
}

async function buildWorkReport(directory: string, collectorID: string): Promise<WorkspaceProjectSetupReport> {
  const { approval, receipt } = await readWorkEvidence(directory)
  return parseWorkspaceProjectSetupReport({ schemaVersion: 2, collectorID, approval, receipt })
}

function reportAcknowledgement(value: unknown, report: WorkspaceProjectSetupReport, json: boolean): CLIResult {
  const ack = parseWorkspaceOfflineSetupReportAck(value)
  if (ack.requestID !== report.receipt.requestID || ack.reportSHA256 !== workspaceProjectSetupReportSHA256(report)) throw new Error("Ack mismatch")
  return { exitCode: 0, stderr: "", stdout: json ? JSON.stringify({ reported: true, ack }, null, 2) : `Work setup receipt reported for request ${ack.requestID}.` }
}

function collectorCredentials(cli: WorkCLIOptions): { token: string; id: string } | undefined {
  const token = cli.collectorToken ?? process.env.CHECK_COLLECTOR_TOKEN, id = cli.collectorID ?? process.env.CHECK_COLLECTOR_ID
  return token && id ? { token, id } : undefined
}

async function reportWork(options: ReportWorkArgs, cli: WorkCLIOptions): Promise<CLIResult> {
  const credentials = collectorCredentials(cli)
  if (!credentials) return failure("Work setup reporting requires CHECK_COLLECTOR_TOKEN and CHECK_COLLECTOR_ID.")
  let target: WorkspaceAPITarget
  try { target = reportTarget(options, credentials.token) }
  catch { return failure("Use an authenticated HTTPS origin (or HTTP loopback), a valid conversation and private evidence directory.") }
  let report: WorkspaceProjectSetupReport
  try { report = await buildWorkReport(options.out, credentials.id) }
  catch { return failure("Local Work setup evidence is invalid or unavailable. No report was sent.") }
  if (new TextEncoder().encode(JSON.stringify(report)).byteLength > WORKSPACE_PROJECT_SETUP_REPORT_MAX_BYTES) return failure("The validated report exceeds the transport limit. No report was sent.")
  let response: Awaited<ReturnType<typeof sendWorkReport>>
  try { response = await sendWorkReport(target, report, cli) }
  catch { return failure(REPORT_FAILURE) }
  const statusError = reportStatusMessage(response.status)
  if (statusError) return failure(statusError)
  try {
    return reportAcknowledgement(response.value, report, options.json)
  } catch { return failure("The server acknowledgement was invalid. The local evidence remains unchanged.") }
}

export async function runWorkspaceProjectSetupWork(args: string[], options: WorkCLIOptions = {}): Promise<CLIResult> {
  if (args.length === 1 && ["--help", "-h"].includes(args[0] ?? "")) return { exitCode: 0, stdout: USAGE, stderr: "" }
  let parsed: ParsedArgs
  try { parsed = parseArgs(args) } catch (error) { return failure(error instanceof Error ? error.message : USAGE) }
  return parsed.mode === "run-work" ? runWithApproval(parsed, options) : reportWork(parsed, options)
}

if (import.meta.main) {
  const result = await runWorkspaceProjectSetupWork(process.argv.slice(2))
  if (result.stdout) console.log(result.stdout)
  if (result.stderr) console.error(result.stderr)
  process.exitCode = result.exitCode
}
