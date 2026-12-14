import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { serveWorkspaceImport } from "../scripts/serve-workspace-import"

const binding = { schemaVersion: 1, bindingID: "11111111-1111-4111-8111-111111111111",
  repository: "https://github.com/fixture/private", baseBranch: "main", workingBranch: "feature/import", status: "pending", baseCommit: null }
const scope = { schemaVersion: 1, tenantID: "team-a", conversationID: "task-a", workspaceID: "task-a", bucket: "repo", binding }
const peer = "test-private-import-peer"

test("the loopback import host fences its checkout, rejects foreign scope and recovers ownership after termination", async () => {
  const root = await mkdtemp(join(tmpdir(), "aboiteau-peer-test-"))
  let child: ReturnType<typeof launch> | undefined
  let restarted: ReturnType<typeof serveWorkspaceImport> | undefined
  function launch() {
    const launcher = process.env.ABOITEAU_IMPORT_HOST_ARTIFACT ?? "scripts/serve-workspace-import.ts"
    return Bun.spawn([process.execPath, "--no-install", launcher, root, "0"], { env: { ...process.env, ABOITEAU_GIT_CREDENTIAL: "fixture-operator-token" },
      cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", stdin: "ignore",
    })
  }
  try {
    await Promise.all([
      writeFile(join(root, "peer-token"), peer, { mode: 0o600 }),
      writeFile(join(root, "scope.json"), JSON.stringify(scope), { mode: 0o600 }),
    ])
    child = launch()
    const output = child.stdout.getReader()
    const first = await output.read()
    output.releaseLock()
    if (first.done) throw new Error("Importer exited before publishing its address")
    const origin = String(JSON.parse(new TextDecoder().decode(first.value)).listening)
    expect(new URL(origin).hostname).toBe("127.0.0.1")
    expect(() => serveWorkspaceImport(root, 0)).toThrow()
    const url = new URL("/workspace/repository/import", origin)
    const body = JSON.stringify({ schemaVersion: 1, tenantID: scope.tenantID, conversationID: "other", binding })
    const denied = await fetch(url, { method: "POST", body })
    expect(denied.status).toBe(401)
    const foreign = await fetch(url, { method: "POST", body, headers: { authorization: `Bearer ${peer}` } })
    expect(foreign.status).toBe(404)

    child.kill("SIGKILL")
    await child.exited
    process.env.ABOITEAU_GIT_CREDENTIAL = "fixture-operator-token"
    restarted = serveWorkspaceImport(root, 0)
    expect((await fetch(new URL("/anything", restarted.url))).status).toBe(404)
    await restarted.stop()
    restarted = undefined
    await writeFile(join(root, "scope.json"), JSON.stringify({ ...scope, conversationID: "other" }))
    expect(() => serveWorkspaceImport(root, 0)).toThrow("persisted owner")
    expect((await readFile(join(root, "import-owner.sqlite"))).includes(Buffer.from(peer))).toBe(false)
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    if (child) await child.exited
    if (restarted) await restarted.stop()
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

test("a shared configuration directory is rejected before reading any secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "aboiteau-peer-permissions-"))
  try {
    const shared = join(root, "shared")
    await mkdir(shared, { mode: 0o755 })
    expect(() => serveWorkspaceImport(shared, 0)).toThrow("permissions")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("the packaged installer races safely, preserves its peer on retry and rejects retargeting", async () => {
  const parent = await mkdtemp(join(tmpdir(), "aboiteau-install-"))
  const root = join(parent, "scope"), selection = join(parent, "selected.json")
  const ready = join(parent, "ready.json"), git = join(parent, "git-token")
  const launcher = process.env.ABOITEAU_IMPORT_HOST_ARTIFACT ?? "scripts/serve-workspace-import.ts"
  const settings = { protocolVersion: 1, mode: "local", backend: "filesystem",
    capabilities: { persistent: true, conditionalWrites: true }, endpoint: "http://127.0.0.1:4101",
    region: "local", accessKeyId: "fixture-access", secretAccessKey: "fixture-secret" }
  async function init(bucket = scope.bucket, selectionPath = selection) {
    const child = Bun.spawn([process.execPath, "--no-install", launcher, "init", root, scope.tenantID,
      scope.conversationID, scope.workspaceID, bucket, selectionPath, ready, git], {
      cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", stdin: "ignore",
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(stdout + stderr).not.toContain("test_only_fixture_git_credential")
    expect(stdout + stderr).not.toContain(settings.secretAccessKey)
    return { code, stdout }
  }
  try {
    await Promise.all([
      writeFile(selection, JSON.stringify({ workspaceRepository: binding }), { mode: 0o600 }),
      writeFile(ready, JSON.stringify(settings), { mode: 0o600 }),
      writeFile(git, "gpx_" + "a".repeat(64), { mode: 0o600 }),
    ])
    const installs = await Promise.all([init(), init()])
    expect(installs.map(run => run.code)).toEqual([0, 0])
    expect(installs.map(run => JSON.parse(run.stdout).status).sort()).toEqual(["existing", "installed"])
    const initialPeer = await readFile(join(root, "peer-token"), "utf8")
    expect(initialPeer.trim()).toMatch(/^[a-zA-Z0-9_-]{43}$/)
    expect((await stat(root)).mode & 0o777).toBe(0o700)
    for (const name of ["stow-ready.json", "scope.json", "peer-token"]) {
      expect((await stat(join(root, name))).mode & 0o777).toBe(0o600)
    }
    expect(JSON.parse(await readFile(join(root, "scope.json"), "utf8"))).toEqual(scope)
    process.env.ABOITEAU_GIT_CREDENTIAL = "fixture-operator-token"
    const host = serveWorkspaceImport(root, 0)
    try {
      expect((await init("different-bucket")).code).toBeGreaterThan(0)
      expect(JSON.parse((await init()).stdout).status).toBe("existing")
      const linked = join(parent, "link")
      await symlink(selection, linked)
      expect((await init(scope.bucket, linked)).code).toBeGreaterThan(0)
      const body = { schemaVersion: 1, tenantID: scope.tenantID, conversationID: "another-task", binding }
      const denied = await fetch(new URL("/workspace/repository/import", host.url), { method: "POST",
        headers: { authorization: "Bearer " + initialPeer.trim() }, body: JSON.stringify(body) })
      expect(denied.status).toBe(404)
    } finally { await host.stop() }
    expect(await readFile(join(root, "peer-token"), "utf8")).toBe(initialPeer)
    expect((await readdir(parent)).some(name => name.startsWith(".import-scope-"))).toBe(false)
  } finally { await rm(parent, { recursive: true, force: true }) }
}, 15_000)
