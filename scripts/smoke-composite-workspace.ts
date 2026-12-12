import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { boundedDockerRunner, collectWorkspaceCheck } from "./workspace-check-docker"
import { readOfflineSetupEvidence } from "./workspace-offline-setup-evidence"
import { verifyWorkspaceCheckSnapshot, WORKSPACE_BASE_CHECK_HEAD_PATH, WORKSPACE_BASE_CHECK_SNAPSHOT_PATH } from "../src/workspace-check-snapshot"
import {
  WORKSPACE_OFFLINE_SETUP_ARGV, WORKSPACE_OFFLINE_SETUP_ARTIFACT, WORKSPACE_OFFLINE_SETUP_BUN_VERSION,
  WORKSPACE_OFFLINE_SETUP_LOCKFILE, WORKSPACE_OFFLINE_SETUP_MANIFEST, WORKSPACE_OFFLINE_SETUP_PROFILE,
} from "../src/workspace-offline-setup"
import { parseWorkspacePatch } from "../src/workspace-patch"
import { parseWorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { parseSourceRestore, WORKSPACE_SOURCE_CHECKPOINT, WORKSPACE_SOURCE_RESTORE } from "../src/workspace-source-checkpoint"

const docker = boundedDockerRunner()
const runID = randomUUID()
const label = "org.aboiteau.composite-smoke=" + runID
const token = "synthetic-" + randomUUID()
const repository = "https://github.com/example/composite-smoke"
const workingBranch = "aboiteau/check"
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

async function dock(args: string[]): Promise<string> {
  const result = await docker(args, { timeoutMs: 30_000 })
  if (result.exitCode !== 0 || result.timedOut || result.outputExceeded) {
    throw new Error(`Docker ${args[0]} failed: ${new TextDecoder().decode(result.stderr).slice(0, 1500)}`)
  }
  return new TextDecoder().decode(result.stdout).trim()
}

async function image(tag: string) {
  const [id, platform, bytes] = (await dock(["image", "inspect", tag, "--format", "{{.Id}} {{.Os}}/{{.Architecture}} {{.Size}}"])).split(" ")
  assert.match(id, /^sha256:[a-f0-9]{64}$/)
  return { id, platform, bytes: Number(bytes) }
}

async function control(origin: string, path: string, body?: BodyInit, contentType = "application/json") {
  const response = await fetch(origin + path, {
    method: body === undefined ? "GET" : "POST", body, redirect: "error",
    headers: { authorization: "Bearer " + token, "content-type": contentType }, signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok) throw new Error(`${path} failed (${response.status}): ${(await response.text()).slice(0, 500)}`)
  return response
}

async function launch(name: string, agent: Awaited<ReturnType<typeof image>>) {
  await dock(["run", "--pull=never", "--platform", agent.platform, "--detach", "--label", label,
    "--name", name, "--env", "CONTROL_TOKEN=" + token, "--publish", "127.0.0.1::4001", agent.id])
  const address = await dock(["port", name, "4001/tcp"])
  assert.match(address, /^127\.0\.0\.1:[0-9]+$/)
  const origin = "http://" + address
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const health = await fetch(origin + "/health", { signal: AbortSignal.timeout(1000) }).catch(() => undefined)
    if (health?.ok) {
      assert.equal((await fetch(origin + "/status", { signal: AbortSignal.timeout(1000) })).status, 401)
      assert.equal((await (await control(origin, "/status")).json()).initialized, false)
      return origin
    }
    await Bun.sleep(200)
  }
  throw new Error("Container control service did not become healthy")
}

function asAgent(name: string, ...argv: string[]) {
  return dock(["exec", "--user", "1001:1001", "--workdir", "/workspace", name, "env", "-u", "CONTROL_TOKEN", ...argv])
}

async function seedRepository(name: string, origin: string) {
  await control(origin, "/configure", "{}")
  await control(origin, "/start", "{}")
  await asAgent(name, "bash", "-euc", [
    "git init -q --template= -b aboiteau/check",
    "git config user.name 'Composite Smoke'",
    "git config user.email fixture@example.invalid",
    "git config core.hooksPath /dev/null",
    "git remote add origin https://github.com/example/composite-smoke",
    "printf 'delete me' > removed.txt",
    "git add removed.txt",
    "git commit -qm base",
    "printf 'linked bytes\\n' > target.txt",
    "printf '\\000\\377\\012' > binary.dat",
    "printf '#!/bin/sh\\nexit 0\\n' > run.sh",
    "chmod 755 run.sh",
    "ln -s target.txt shortcut",
    "rm removed.txt",
    "git add target.txt binary.dat run.sh shortcut removed.txt",
    "git commit -qm candidate",
  ].join("\n"))
  const [base, commit, tree, baseTree] = (await asAgent(name, "git", "rev-parse", "HEAD^", "HEAD", "HEAD^{tree}", "HEAD~1^{tree}")).split("\n")
  const binding = parseWorkspaceRepositoryReceipt({ schemaVersion: 1, bindingID: runID, repository, baseBranch: "main", workingBranch, expectedBaseCommit: base, status: "bound", baseCommit: base })
  // Seed the synthetic binding mirror instead of cloning from a live repository.
  await asAgent(name, "bun", "-e", 'await Bun.write("/var/lib/aboiteau/state/workspace-repository.json", process.argv[1])', JSON.stringify(binding))
  await control(origin, "/configure", JSON.stringify({ workspaceRepository: binding }))
  const started = await (await control(origin, "/start", "{}")).json()
  assert.deepEqual(started.workspaceRepository, binding)
  return { binding, base, commit, tree, baseTree }
}

async function capture(origin: string, name: string, fixture: Awaited<ReturnType<typeof seedRepository>>) {
  const request = JSON.stringify({ workspaceRepository: fixture.binding })
  const patch = new Uint8Array(await (await control(origin, WORKSPACE_SOURCE_CHECKPOINT, request)).arrayBuffer())
  const { base, commit, tree } = fixture
  assert.deepEqual(parseWorkspacePatch(patch, repository).revision, { base, commit, tree })
  // Model the regular-file half with Git metadata and the committed link absent.
  await asAgent(name, "rm", "shortcut")
  const workspace = new Uint8Array(await (await control(origin, "/checkpoint?part=workspace")).arrayBuffer())
  const state = new Uint8Array(await (await control(origin, "/checkpoint?part=state")).arrayBuffer())
  return { patch, workspace, state }
}

async function restore(origin: string, name: string, saved: Awaited<ReturnType<typeof capture>>, fixture: Awaited<ReturnType<typeof seedRepository>>) {
  await control(origin, "/restore?part=workspace", saved.workspace, "application/gzip")
  assert.equal((await (await control(origin, "/status")).json()).initialized, false)
  await asAgent(name, "test", "!", "-L", "shortcut")
  await asAgent(name, "bun", "-e", 'await Bun.write("shortcut", "synthetic conflict")')
  await assert.rejects(control(origin, WORKSPACE_SOURCE_RESTORE, saved.patch, "application/octet-stream"), /failed \(409\)/)
  assert.equal(await asAgent(name, "cat", "shortcut"), "synthetic conflict")
  assert.equal((await (await control(origin, "/status")).json()).initialized, false)
  await control(origin, "/restore?part=workspace", saved.workspace, "application/gzip")
  const response = await control(origin, WORKSPACE_SOURCE_RESTORE, saved.patch, "application/octet-stream")
  const reconciliation = parseSourceRestore(await response.json())
  assert.equal(reconciliation.status, "reconciled")
  assert.equal(reconciliation.created, 1)
  await control(origin, "/restore?part=state", saved.state, "application/gzip")
  await control(origin, "/configure", JSON.stringify({ workspaceRepository: fixture.binding }))
  const started = await (await control(origin, "/start", "{}")).json()
  assert.equal(started.ok, true)
  assert.deepEqual(started.workspaceRepository, fixture.binding)
  assert.equal(await asAgent(name, "bun", "-e", check), "linked bytes")
  return reconciliation
}

const check = `import assert from "node:assert/strict";
import { existsSync, readFileSync, readlinkSync, statSync } from "node:fs";
assert.equal(readlinkSync("shortcut"), "target.txt");
assert.equal(statSync("run.sh").mode & 0o777, 0o755);
assert.equal(existsSync("removed.txt"), false);
assert.deepEqual([...readFileSync("binary.dat")], [0, 255, 10]);
process.stdout.write(readFileSync("shortcut"));`.replaceAll("\n", " ")

type FixtureRevision = Awaited<ReturnType<typeof seedRepository>>

async function exactSnapshot(origin: string, fixture: FixtureRevision, regularFilesOnly: boolean) {
  const exported = await control(origin, "/workspace/checks/snapshot", JSON.stringify({ workspaceRepository: fixture.binding, commit: fixture.commit }))
  const snapshot = await verifyWorkspaceCheckSnapshot(await exported.json(), { regularFilesOnly })
  assert.equal(snapshot.commit, fixture.commit)
  assert.equal(snapshot.tree, fixture.tree)
  return snapshot
}

async function exactFreshness(origin: string, fixture: FixtureRevision) {
  const head = await (await control(origin, "/workspace/checks/head", JSON.stringify({ workspaceRepository: fixture.binding }))).json()
  return head.commit === fixture.commit && head.tree === fixture.tree ? "matched" as const : "stale" as const
}

async function checkRestoredCommit(origin: string, directory: string, checkerID: string, fixture: FixtureRevision) {
  const snapshot = await exactSnapshot(origin, fixture, false)
  assert.deepEqual(snapshot.symlinks, [{ path: "shortcut", target: "target.txt" }])
  const fresh = () => exactFreshness(origin, fixture)
  await mkdir(directory, { mode: 0o700 })
  const request = { requestID: randomUUID(), expectedBindingID: fixture.binding.bindingID, commitOID: fixture.commit,
    imageID: checkerID, timeoutMs: 30_000, argv: ["bun", "-e", check] }
  const receipt = await collectWorkspaceCheck({ directory, request, snapshot, before: await fresh(), after: fresh })
  assert.equal(receipt.outcome, "passed", `See the checker evidence in ${directory}`)
  assert.equal(receipt.cleanupConfirmed, true)
  assert.deepEqual(receipt.freshness, { before: "matched", after: "matched" })
  assert.equal(await readFile(join(directory, "stdout.log"), "utf8"), "linked bytes\n")
  return receipt
}

async function checkRecordedBase(origin: string, directory: string, checkerID: string, fixture: FixtureRevision) {
  const body = JSON.stringify({ workspaceRepository: fixture.binding })
  const snapshot = await verifyWorkspaceCheckSnapshot(await (await control(origin, WORKSPACE_BASE_CHECK_SNAPSHOT_PATH, body)).json())
  assert.equal(snapshot.commit, fixture.base)
  assert.equal(snapshot.tree, fixture.baseTree)
  assert.notEqual(snapshot.tree, fixture.tree)
  assert.deepEqual(snapshot.files.map(file => file.path), ["removed.txt"])

  const fresh = async () => {
    const head = await (await control(origin, WORKSPACE_BASE_CHECK_HEAD_PATH, body)).json()
    return head.commit === fixture.base && head.tree === fixture.baseTree ? "matched" as const : "stale" as const
  }
  await mkdir(directory, { mode: 0o700 })
  const request = { requestID: randomUUID(), expectedBindingID: fixture.binding.bindingID, commitOID: fixture.base,
    target: "bound_base" as const, imageID: checkerID, timeoutMs: 30_000,
    argv: ["bun", "-e", 'if (await Bun.file("target.txt").exists()) process.exit(1); console.log(await Bun.file("removed.txt").text())'] }
  const receipt = await collectWorkspaceCheck({ directory, request, snapshot, before: await fresh(), after: fresh })
  assert.equal(receipt.outcome, "passed")
  assert.equal(receipt.cleanupConfirmed, true)
  assert.deepEqual(receipt.freshness, { before: "matched", after: "matched" })
  assert.equal(await readFile(join(directory, "stdout.log"), "utf8"), "delete me\n")
  assert.equal(await exactFreshness(origin, fixture), "matched", "Checking the recorded base must preserve the working head")
  return receipt
}

/** Use a separate committed two-file fixture after the restored-link check. */
async function seedSetupCommit(name: string, previous: FixtureRevision): Promise<FixtureRevision> {
  await asAgent(name, "git", "rm", "--", "target.txt", "binary.dat", "run.sh", "shortcut")
  await asAgent(name, "bun", "-e", 'await Bun.write("package.json", process.argv[1]); await Bun.write("bun.lock", process.argv[2])',
    WORKSPACE_OFFLINE_SETUP_MANIFEST, WORKSPACE_OFFLINE_SETUP_LOCKFILE)
  await asAgent(name, "git", "add", "--", "package.json", "bun.lock")
  await asAgent(name, "git", "commit", "-qm", "pinned offline setup inputs")
  const [commit, tree] = (await asAgent(name, "git", "rev-parse", "HEAD", "HEAD^{tree}")).split("\n")
  return { ...previous, commit, tree }
}

async function proveOfflineSetup({ origin, name, directory, checkerID, fixture }: {
  origin: string; name: string; directory: string; checkerID: string; fixture: FixtureRevision
}) {
  const selected = await seedSetupCommit(name, fixture)
  const snapshot = await exactSnapshot(origin, selected, true)
  const fresh = () => exactFreshness(origin, selected)
  const status = () => asAgent(name, "git", "--no-optional-locks", "status", "--porcelain")
  const beforeStatus = await status()
  await asAgent(name, "test", "!", "-e", "node_modules")
  await mkdir(directory, { mode: 0o700 })
  const request = { requestID: randomUUID(), expectedBindingID: selected.binding.bindingID, commitOID: selected.commit,
    imageID: checkerID, timeoutMs: 30_000, argv: [...WORKSPACE_OFFLINE_SETUP_ARGV] }
  const receipt = await collectWorkspaceCheck({ directory, request, snapshot, before: await fresh(), after: fresh, allowOfflineSetup: true })
  assert.equal(receipt.outcome, "passed", `See the setup evidence in ${directory}`)
  assert.equal(receipt.cleanupConfirmed, true)
  assert.deepEqual(receipt.freshness, { before: "matched", after: "matched" })
  assert.equal(receipt.request.imageID, checkerID)
  const evidence = await readOfflineSetupEvidence(directory, receipt)
  const lock = new TextEncoder().encode(WORKSPACE_OFFLINE_SETUP_LOCKFILE)
  const manifest = new TextEncoder().encode(WORKSPACE_OFFLINE_SETUP_MANIFEST)
  assert.deepEqual(evidence, {
    profile: WORKSPACE_OFFLINE_SETUP_PROFILE, tool: { name: "bun", version: WORKSPACE_OFFLINE_SETUP_BUN_VERSION },
    manifest: { path: "package.json", sha256: digest(manifest) }, lockfile: { path: "bun.lock", sha256: digest(lock) },
    artifactSHA256: digest(await readFile(new URL("../" + WORKSPACE_OFFLINE_SETUP_ARTIFACT, import.meta.url))),
    policy: { network: "disabled", lifecycleHooks: "disabled", filesystem: "disposable" },
  })
  assert.equal(await status(), beforeStatus)
  await asAgent(name, "test", "!", "-e", "node_modules")
  return { receipt, evidence }
}

const { AGENT_IMAGE, CHECK_IMAGE, COMPOSITE_SMOKE_OUT, GITHUB_SHA, QUALIFICATION_REVISION } = process.env
if (!AGENT_IMAGE || !CHECK_IMAGE) throw new Error("Set AGENT_IMAGE and CHECK_IMAGE to the locally built images")
const [agent, checker, daemon] = await Promise.all([image(AGENT_IMAGE), image(CHECK_IMAGE), dock(["info", "--format", "{{.OSType}} {{.Architecture}}"])])
const hostPlatform = daemon === "linux x86_64" ? "linux/amd64" : "linux/arm64"
assert.match(daemon, /^linux (x86_64|aarch64|arm64)$/)
assert.equal(agent.platform, hostPlatform, "Conversation image must match the Docker host architecture")
assert.equal(checker.platform, hostPlatform, "Checker image must match the Docker host architecture")
const directory = COMPOSITE_SMOKE_OUT ?? await mkdtemp(join(tmpdir(), "aboiteau-composite-smoke-"))
if (COMPOSITE_SMOKE_OUT) await mkdir(directory, { mode: 0o700 })
console.log(`Composite smoke evidence: ${directory}`)

try {
  const sourceName = "aboiteau-composite-source-" + runID
  const source = await launch(sourceName, agent)
  const fixture = await seedRepository(sourceName, source)
  const saved = await capture(source, sourceName, fixture)
  const restoreName = "aboiteau-composite-restore-" + runID
  const restored = await launch(restoreName, agent)
  const reconciliation = await restore(restored, restoreName, saved, fixture)
  const checkReceipt = await checkRestoredCommit(restored, join(directory, "check"), checker.id, fixture)
  const baseCheck = await checkRecordedBase(restored, join(directory, "base-check"), checker.id, fixture)
  const offlineSetup = await proveOfflineSetup({ origin: restored, name: restoreName, directory: join(directory, "setup"), checkerID: checker.id, fixture })
  const summary = { sourceRevision: QUALIFICATION_REVISION ?? GITHUB_SHA ?? null, platform: hostPlatform, agent, checker, fixture,
    workspaceArchiveSHA256: digest(saved.workspace), stateArchiveSHA256: digest(saved.state), sourcePatchSHA256: digest(saved.patch), reconciliation, checkReceipt, baseCheck, offlineSetup }
  await writeFile(join(directory, "summary.json"), JSON.stringify(summary, null, 2) + "\n", { mode: 0o600 })
  console.log(`Passed composite restore and exact-commit check for ${fixture.commit} (${fixture.tree})`)
  console.log(`Passed recorded-base check for ${fixture.base} (${fixture.baseTree}) with the working head preserved`)
  console.log(`Passed pinned offline setup for ${offlineSetup.receipt.request.commitOID} (${offlineSetup.receipt.treeOID})`)
} finally {
  const ids = await dock(["container", "ls", "--all", "--filter", "label=" + label, "--format", "{{.ID}}"])
  if (ids) await dock(["rm", "--force", ...ids.split("\n")])
}
