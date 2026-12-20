import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runWorkspaceProjectSetupWork } from "../scripts/workspace-project-setup-work"
import { dockerResult, checkSnapshotFiles } from "./fixtures/workspace-check"
import { parseWorkspaceCheckIntent } from "../src/workspace-check"
import { workspaceCheckTreeEntries } from "../src/workspace-check-snapshot"
import {
  parseWorkspaceProjectSetupApproval, parseWorkspaceProjectSetupReport, workspaceProjectSetupApprovalSHA256,
  workspaceProjectSetupArgv, workspaceProjectSetupInventory, workspaceProjectSetupReportSHA256,
  WORKSPACE_PROJECT_SETUP_INTENTS_SEGMENT, WORKSPACE_PROJECT_SETUP_REPORTS_SEGMENT, WORKSPACE_PROJECT_SETUP_TIMEOUT_MS,
  type WorkspaceProjectSetupApproval,
} from "../src/workspace-project-setup-report"
import { checkBinding } from "./fixtures/workspace-check"
import type { DockerRunner } from "../scripts/workspace-check-docker"

const roots: string[] = []
const apiToken = "work-fixture-api-token", operatorToken = "work-fixture-operator-token", collectorToken = "work-fixture-collector-token", collectorID = "33333333-3333-4333-8333-333333333333"
const cacheBytes = Buffer.from("sealed-cache-fixture")
const imageID = "sha256:" + "c".repeat(64)
const manifest = JSON.stringify({ name: "setup-work-fixture", dependencies: { alpha: "1.0.0" } })
const integrity = `sha512-${Buffer.alloc(64, 7).toString("base64")}`
const lockfile = JSON.stringify({ lockfileVersion: 2, configVersion: 1,
  workspaces: { "": { name: "setup-work-fixture", dependencies: { alpha: "1.0.0" } } },
  packages: { alpha: ["alpha@1.0.0", "", {}, integrity] } })
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex")
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "setup-work-test-")); roots.push(root)
  const snapshot = await checkSnapshotFiles({ "package.json": manifest, "bun.lock": lockfile, "extra.ts": "export {}\n" })
  const tree = snapshot.objects.find(object => object.oid === snapshot.tree)
  if (!tree) throw new Error("tree fixture missing")
  const entries = workspaceCheckTreeEntries(Buffer.from(tree.contentBase64, "base64"), snapshot.tree.length)
  const oidFor = (name: string) => entries.find(entry => entry.name === name)?.oid ?? ""
  const profile = { schemaVersion: 1, source: { repository: checkBinding.repository, commit: snapshot.commit, tree: snapshot.tree,
    manifestSHA256: sha(manifest), lockfileSHA256: sha(lockfile) },
    checker: { imageID, platform: "linux/amd64", bunVersion: "1.4.5" }, registry: "https://registry.npmjs.org",
    cache: { sha256: sha(cacheBytes), bytes: cacheBytes.byteLength } }
  const approval = parseWorkspaceProjectSetupApproval({ schemaVersion: 1, profile,
    inputs: { manifestOID: oidFor("package.json"), lockfileOID: oidFor("bun.lock") }, inventory: workspaceProjectSetupInventory([{ name: "alpha", version: "1.0.0" }]) })
  const approvalPath = join(root, "approval.json"), cachePath = join(root, "cache.pack"), output = join(root, "work-evidence")
  await writeFile(approvalPath, JSON.stringify(approval), { mode: 0o600 })
  await writeFile(cachePath, cacheBytes, { mode: 0o600 })
  return { root, snapshot, approval, approvalPath, cachePath, output }
}

function apiHarness(input: Awaited<ReturnType<typeof fixture>>, opts: { stale?: boolean; baseFreshness?: boolean; badAck?: boolean; calls?: string[] } = {}) {
  const calls = opts.calls ?? [], requestIDs: string[] = []
  const fetcher = async (request: Request) => {
    const path = new URL(request.url).pathname
    calls.push(`${request.method} ${path}`)
    if (path.endsWith("/repository")) {
      expect(request.headers.get("authorization")).toBe(`Bearer ${apiToken}`)
      return Response.json({ workspaceRepository: input.snapshot.workspaceRepository })
    }
    if (path.endsWith("/" + WORKSPACE_PROJECT_SETUP_INTENTS_SEGMENT)) {
      expect(request.headers.get("authorization")).toBe(`Bearer ${operatorToken}`)
      const body = await request.json() as Record<string, unknown>
      const requestID = String(body.requestID); requestIDs.push(requestID)
      expect(body).toEqual({ requestID, expectedBindingID: input.snapshot.workspaceRepository.bindingID,
        approvalSHA256: workspaceProjectSetupApprovalSHA256(input.approval) })
      const intent = parseWorkspaceCheckIntent({ requestID, expectedBindingID: input.snapshot.workspaceRepository.bindingID,
        commitOID: input.snapshot.commit, argv: workspaceProjectSetupArgv(workspaceProjectSetupApprovalSHA256(input.approval)), imageID,
        timeoutMs: WORKSPACE_PROJECT_SETUP_TIMEOUT_MS, schemaVersion: 1, mode: "committed_only", binding: input.snapshot.workspaceRepository,
        status: "exported", checksNotRun: true, createdAt: 1000,
        source: { treeOID: input.snapshot.tree, sourceSHA256: input.snapshot.snapshotSHA256 }, worktreeChanges: "unverified" })
      return Response.json({ workspaceCheck: intent }, { status: 201 })
    }
    const requestID = requestIDs[0]
    if (path.endsWith(`/checks/${requestID}/source`)) {
      expect(request.headers.get("authorization")).toBe(`Bearer ${apiToken}`)
      return Response.json(JSON.parse(input.snapshot.canonicalJSON))
    }
    if (path.endsWith(`/checks/${requestID}/freshness`)) {
      expect(request.headers.get("authorization")).toBe(`Bearer ${apiToken}`)
      return Response.json({ requestID, expectedBindingID: input.snapshot.workspaceRepository.bindingID,
      commitOID: input.snapshot.commit, observedCommitOID: input.snapshot.commit, observedTreeOID: input.snapshot.tree,
      status: opts.stale ? "stale" : "current", mode: "committed_only", checksNotRun: true, worktreeChanges: "unverified",
      ...(opts.baseFreshness ? { target: "bound_base" } : {}) })
    }
    if (path.endsWith("/" + WORKSPACE_PROJECT_SETUP_REPORTS_SEGMENT)) {
      expect(request.headers.get("authorization")).toBe(`Bearer ${collectorToken}`)
      const report = parseWorkspaceProjectSetupReport(await request.json())
      expect(report.approval).toEqual(input.approval)
      const digest = opts.badAck ? "0".repeat(64) : workspaceProjectSetupReportSHA256(report)
      return Response.json({ requestID: report.receipt.requestID, reportSHA256: digest, reportedAt: 2000 }, { status: 201 })
    }
    return new Response("Unexpected request", { status: 404 })
  }
  return { fetcher, calls, requestIDs }
}

function setupDocker(snapshotApproval: WorkspaceProjectSetupApproval, options: { calls?: string[] } = {}): DockerRunner {
  const calls = options.calls ?? [], state = { exists: false, id: "", started: false }
  const image = [{ Id: imageID, Os: "linux", Architecture: "amd64", Config: {
    Labels: { "org.aboiteau.setup.profile": "bun-project-offline-v1" }, User: "65532:65532", Cmd: [],
    Entrypoint: ["/usr/local/bin/bun", "--no-env-file", "--no-install", "/opt/aboiteau-project-setup/runtime/project-setup/bootstrap.ts"],
    Env: ["PATH=/usr/local/bin:/usr/bin:/bin", "BUN_OPTIONS="], Volumes: null,
  } }] as const
  const imageResult = () => dockerResult(JSON.stringify(image))
  const containerResult = () => dockerResult(state.exists ? "fixture-container\n" : "")
  const createResult = (args: string[]) => {
    const name = args[args.indexOf("--name") + 1] ?? ""
    state.id = name.replace("aboiteau-project-setup-", ""); state.exists = true
    return dockerResult("fixture-container\n")
  }
  const inspectResult = () => dockerResult(JSON.stringify([{ Id: "d".repeat(64), Image: imageID,
    HostConfig: { NetworkMode: "none", ReadonlyRootfs: true, Privileged: false, Binds: null },
    Config: { User: "65532:65532", Env: image[0].Config.Env, Labels: { "org.aboiteau.check.request": state.id, "org.aboiteau.check.collector": state.id } },
    ...(state.started ? { State: { Status: "exited", Running: false, OOMKilled: false, ExitCode: 0 } } : {}) }]))
  const startResult = async (config: Parameters<DockerRunner>[1]) => {
    state.started = true
    expect(config.timeoutMs).toBe(WORKSPACE_PROJECT_SETUP_TIMEOUT_MS)
    const inputStream = config.inputStream
    if (!inputStream) throw new Error("Expected a streamed cache frame")
    const frame = Buffer.from(await new Response(inputStream).arrayBuffer()), separator = frame.indexOf(10)
    const header = JSON.parse(frame.subarray(0, separator).toString()) as { profile: WorkspaceProjectSetupApproval["profile"]; manifest: string; lockfile: string }
    expect(header.profile).toEqual(snapshotApproval.profile)
    expect(header.manifest).toBe(manifest); expect(header.lockfile).toBe(lockfile)
    expect(frame.subarray(separator + 1)).toEqual(cacheBytes)
    return dockerResult(JSON.stringify({ schemaVersion: 1, packages: [{ name: "alpha", version: "1.0.0" }] }))
  }
  const removeResult = () => { state.exists = false; return dockerResult() }
  const handlers: Record<string, (args: string[], config: Parameters<DockerRunner>[1]) => Promise<ReturnType<typeof dockerResult>> | ReturnType<typeof dockerResult>> = {
    image: async () => imageResult(), container: async () => containerResult(), create: async args => createResult(args),
    inspect: async () => inspectResult(), start: async (_args, config) => startResult(config), rm: async () => removeResult(),
  }
  return async (args, config) => {
    const action = args[0] ?? ""
    calls.push(`docker ${action}`)
    const handler = handlers[action]
    if (!handler) throw new Error(`Unexpected Docker operation: ${action}`)
    return handler(args, config)
  }
}

const conversation = "tenant:default:agent:default:task:setup"
const conversationPath = encodeURIComponent(conversation)
function argsFor(fixtureValue: Awaited<ReturnType<typeof fixture>>) {
  return ["--url", "https://api.example.test", "--conversation", conversation, "--out", fixtureValue.output]
}

test("run-work verifies the pinned snapshot, performs the isolated checker, then report-work replays exact receipt", async () => {
  const value = await fixture(), events: string[] = [], api = apiHarness(value, { calls: events }), docker = setupDocker(value.approval, { calls: events })
  const run = await runWorkspaceProjectSetupWork(["run-work", ...argsFor(value), "--binding-id", checkBinding.bindingID,
    "--profile", value.approvalPath, "--cache", value.cachePath, "--json"], { apiToken, operatorToken, fetcher: api.fetcher, docker })
  expect(run.exitCode, JSON.stringify(run)).toBe(0)
  expect(events).toEqual([`GET /api/conversations/${conversationPath}/workspace/repository`,
    `POST /api/conversations/${conversationPath}/workspace/${WORKSPACE_PROJECT_SETUP_INTENTS_SEGMENT}`,
    `GET /api/conversations/${conversationPath}/workspace/checks/${api.requestIDs[0]}/source`,
    `GET /api/conversations/${conversationPath}/workspace/checks/${api.requestIDs[0]}/freshness`,
    "docker image", "docker create", "docker inspect", "docker start", "docker inspect", "docker container", "docker inspect", "docker rm", "docker container",
    `GET /api/conversations/${conversationPath}/workspace/checks/${api.requestIDs[0]}/freshness`])
  const before = await readdir(value.output)
  const reportArgs = ["report-work", ...argsFor(value), "--json"]
  const report = await runWorkspaceProjectSetupWork(reportArgs, { collectorToken, collectorID, fetcher: api.fetcher })
  expect(report.exitCode).toBe(0)
  expect(JSON.parse(report.stdout).reported).toBe(true)
  const replay = await runWorkspaceProjectSetupWork(reportArgs, { collectorToken, collectorID, fetcher: api.fetcher })
  expect(replay.exitCode).toBe(0)
  expect(await readdir(value.output)).toEqual(before)
})

test("missing or mismatched sealed cache refuses before any server or Docker action", async () => {
  const value = await fixture(), events: string[] = [], api = apiHarness(value, { calls: events })
  await rm(value.cachePath)
  const result = await runWorkspaceProjectSetupWork(["run-work", ...argsFor(value), "--binding-id", checkBinding.bindingID,
    "--profile", value.approvalPath, "--cache", value.cachePath], { apiToken, operatorToken, fetcher: api.fetcher, docker: async () => { throw new Error("unexpected Docker") } })
  expect(result.exitCode).toBe(1)
  expect(events).toEqual([])
})

test("stale preflight freshness records not_run and never invokes Docker", async () => {
  const value = await fixture(), events: string[] = [], api = apiHarness(value, { stale: true, calls: events })
  const result = await runWorkspaceProjectSetupWork(["run-work", ...argsFor(value), "--binding-id", checkBinding.bindingID,
    "--profile", value.approvalPath, "--cache", value.cachePath, "--json"], { apiToken, operatorToken, fetcher: api.fetcher, docker: async () => { throw new Error("stale setup must not run") } })
  expect(result.exitCode).toBe(2)
  expect(JSON.parse(result.stdout).receipt).toMatchObject({ outcome: "not_run", freshness: { before: "stale", after: "stale" }, cleanupConfirmed: true })
})

test("recorded-base metadata cannot verify freshness for a Work project setup", async () => {
  const value = await fixture(), api = apiHarness(value, { baseFreshness: true })
  const result = await runWorkspaceProjectSetupWork(["run-work", ...argsFor(value), "--binding-id", checkBinding.bindingID,
    "--profile", value.approvalPath, "--cache", value.cachePath, "--json"], { apiToken, operatorToken, fetcher: api.fetcher, docker: async () => { throw new Error("base setup must not run") } })
  expect(result.exitCode).toBe(2)
  expect(JSON.parse(result.stdout).receipt).toMatchObject({ outcome: "not_run", freshness: { before: "unknown", after: "unknown" }, cleanupConfirmed: true })
})

test("report-work refuses a bad ack and never accepts standalone setup evidence", async () => {
  const value = await fixture(), api = apiHarness(value)
  const run = await runWorkspaceProjectSetupWork(["run-work", ...argsFor(value), "--binding-id", checkBinding.bindingID,
    "--profile", value.approvalPath, "--cache", value.cachePath], { apiToken, operatorToken, fetcher: api.fetcher, docker: setupDocker(value.approval) })
  expect(run.exitCode, JSON.stringify(run)).toBe(0)
  const badAck = apiHarness(value, { badAck: true })
  const reportArgs = ["report-work", ...argsFor(value)]
  const rejected = await runWorkspaceProjectSetupWork(reportArgs, { collectorToken, collectorID, fetcher: badAck.fetcher })
  expect(rejected.exitCode).toBe(1)
  const standalone = join(value.root, "standalone")
  await mkdir(standalone, { mode: 0o700 })
  await writeFile(join(standalone, "receipt.json"), JSON.stringify({ schemaVersion: 1, provenance: "local_operator" }), { mode: 0o600 })
  const noSend: Request[] = []
  const refused = await runWorkspaceProjectSetupWork(["report-work", "--url", "https://api.example.test", "--conversation", conversation, "--out", standalone],
    { collectorToken, collectorID, fetcher: async request => { noSend.push(request); return Response.json({}) } })
  expect(refused.exitCode).toBe(1)
  expect(noSend).toHaveLength(0)
})
