import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { access, copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { WORKSPACE_OFFLINE_SETUP_BUN_VERSION } from "../src/workspace-offline-setup"

const repository = "https://github.com/example/project-cache-smoke"
const version = "1.0.0"
const leaf = "aboiteau-setup-smoke-leaf"
const root = "aboiteau-setup-smoke-root"
const dependencies = new Map<string, Record<string, string>>([[leaf, {}], [root, { [leaf]: version }]])
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

function quietEnvironment(home: string) {
  return { HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }
}

async function command(argv: string[], cwd: string, env: Record<string, string>) {
  const child = Bun.spawn(argv, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [status, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()])
  return { status, stdout, stderr }
}

async function checkedCommand(argv: string[], cwd: string, env: Record<string, string>) {
  const result = await command(argv, cwd, env)
  assert.equal(result.status, 0, `${argv.slice(0, 3).join(" ")} failed\n${result.stderr}\n${result.stdout}`)
  return result.stdout.trim()
}

async function makePackage(directory: string, name: string, requires: Record<string, string>) {
  const project = join(directory, name)
  const archive = join(directory, `${name}.tgz`)
  await mkdir(join(project, "package"), { recursive: true })
  const metadata = { name, version, dependencies: requires, scripts: { postinstall: "echo unexpected-hook >> package.json" } }
  await Bun.write(join(project, "package", "package.json"), JSON.stringify(metadata) + "\n")
  await checkedCommand(["tar", "-czf", archive, "package"], project, quietEnvironment(directory))
  return { metadata, bytes: await readFile(archive) }
}

async function startRegistry(directory: string) {
  const packages = new Map(await Promise.all([...dependencies].map(async ([name, requires]) =>
    [name, await makePackage(directory, name, requires)] as const)))
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url)
    const name = url.pathname.split("/")[1] ?? ""
    const pkg = packages.get(name)
    if (!pkg) return new Response(null, { status: 404 })
    if (url.pathname.endsWith(".tgz")) return new Response(new Uint8Array(pkg.bytes))
    const dist = { tarball: `${url.origin}/${name}/-/${name}-${version}.tgz`, integrity: `sha512-${createHash("sha512").update(pkg.bytes).digest("base64")}` }
    return Response.json({ name, "dist-tags": { latest: version }, versions: { [version]: { ...pkg.metadata, dist } } })
  } })
}

async function sealCache(directory: string) {
  const cache = join(directory, "warm-cache")
  const home = join(directory, "home")
  const warm = join(directory, "warm-project")
  await Promise.all([mkdir(cache), mkdir(home), mkdir(warm)])
  const server = await startRegistry(directory)
  const registry = `http://127.0.0.1:${server.port}`
  const artifact = join(directory, "sealed-cache.pack")
  const env = { ...quietEnvironment(home), BUN_INSTALL_CACHE_DIR: cache }
  try {
    await Bun.write(join(warm, "package.json"), JSON.stringify({ name: "aboiteau-project-setup-smoke", private: true, version,
      dependencies: { [root]: version }, trustedDependencies: [root, leaf], scripts: { postinstall: "echo unexpected-hook >> package.json" } }) + "\n")
    await Bun.write(join(warm, "bunfig.toml"), `[install]\nregistry = ${JSON.stringify(registry)}\n`)
    await checkedCommand([process.execPath, "install", "--ignore-scripts", "--no-env-file"], warm, env)
    await checkedCommand([process.execPath, "pm", "cache", "pack", artifact], warm, env)
    return { artifact, registry, warm, home }
  } finally { server.stop(true) }
}

export async function prepareProjectSetupSmoke(directory: string) {
  const sealed = await sealCache(directory)
  const source = join(directory, "source")
  await mkdir(source)
  await Promise.all([copyFile(join(sealed.warm, "package.json"), join(source, "package.json")), copyFile(join(sealed.warm, "bun.lock"), join(source, "bun.lock"))])
  const env = { ...quietEnvironment(sealed.home), GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" }
  const git = (...args: string[]) => checkedCommand(["git", ...args], source, env)
  await git("init", "--quiet", "--template=")
  await git("remote", "add", "origin", repository)
  await git("add", "--", "package.json", "bun.lock")
  await git("-c", "user.name=Setup Smoke", "-c", "user.email=setup-smoke@example.invalid", "commit", "--quiet", "-m", "Pin setup smoke inputs")
  await Bun.write(join(source, ".npmrc"), "registry=http://127.0.0.1:9/\n")
  const [commit, tree, manifest, lockfile, archive] = await Promise.all([git("rev-parse", "HEAD"), git("rev-parse", "HEAD^{tree}"),
    readFile(join(source, "package.json")), readFile(join(source, "bun.lock")), readFile(sealed.artifact)])
  return { ...sealed, source, env, repository, commit, tree, manifest, lockfile, archive, git }
}

async function runSmoke(directory: string, image: string, output: string) {
  const fixture = await prepareProjectSetupSmoke(directory)
  const imageID = await checkedCommand(["docker", "image", "inspect", "--format", "{{.Id}}", image], directory, process.env as Record<string, string>)
  const profile = join(directory, "approval.json")
  const approval = { schemaVersion: 1,
    source: { repository, commit: fixture.commit, tree: fixture.tree, manifestSHA256: digest(fixture.manifest), lockfileSHA256: digest(fixture.lockfile) },
    checker: { imageID, platform: "linux/amd64", bunVersion: WORKSPACE_OFFLINE_SETUP_BUN_VERSION },
    registry: fixture.registry, cache: { sha256: digest(fixture.archive), bytes: fixture.archive.byteLength },
  }
  await Bun.write(profile, JSON.stringify(approval) + "\n")
  const commandPath = join(import.meta.dir, "workspace-project-setup.ts")
  const invocation = (action: string, cache: string, approvedProfile = profile) =>
    [process.execPath, "--no-env-file", commandPath, action, "--profile", approvedProfile, "--source", fixture.source, "--cache", cache]
  const host = process.env as Record<string, string>
  const status = await fixture.git("status", "--porcelain")
  const packages = [leaf, root].map(name => ({ name, version }))
  const plan = JSON.parse(await checkedCommand(invocation("inspect", fixture.artifact), directory, host)) as Record<string, unknown>
  assert.deepEqual(plan, { status: "inputs_verified", profile: approval, packages, setup: "not_run" })
  const altered = join(directory, "altered.pack")
  const changed = Buffer.from(fixture.archive)
  changed[0] = (changed[0] ?? 0) ^ 1
  await Bun.write(altered, changed)
  assert.notEqual((await command(invocation("inspect", join(directory, "missing.pack")), directory, host)).status, 0)
  assert.notEqual((await command(invocation("inspect", altered), directory, host)).status, 0)
  const wrongProfile = join(directory, "wrong-registry.json")
  await Bun.write(wrongProfile, JSON.stringify({ ...approval, registry: "http://127.0.0.1:9" }) + "\n")
  assert.notEqual((await command(invocation("inspect", fixture.artifact, wrongProfile), directory, host)).status, 0)
  await checkedCommand([...invocation("run", fixture.artifact), "--out", output], directory, host)
  const evidence = JSON.parse(await readFile(join(output, "evidence.json"), "utf8")) as Record<string, unknown>
  assert.equal(evidence.outcome, "passed")
  assert.equal(evidence.exitCode, 0)
  assert.equal(evidence.cleanupConfirmed, true)
  assert.equal(evidence.lifecycleHooks, "disabled")
  assert.equal(evidence.network, "disabled")
  assert.deepEqual(evidence.profile, approval)
  assert.deepEqual(evidence.packages, packages)
  assert.equal(await fixture.git("status", "--porcelain"), status)
  assert.deepEqual(await readFile(join(fixture.source, "package.json")), fixture.manifest)
  assert.deepEqual(await readFile(join(fixture.source, "bun.lock")), fixture.lockfile)
  await assert.rejects(access(join(fixture.source, "node_modules")), { code: "ENOENT" })
  console.log(`Passed native project dependency setup at ${fixture.commit} (${fixture.tree})`)
}

if (import.meta.main) {
  const { PROJECT_SETUP_IMAGE, PROJECT_SETUP_SMOKE_OUT } = process.env
  assert(PROJECT_SETUP_IMAGE && PROJECT_SETUP_SMOKE_OUT, "Set PROJECT_SETUP_IMAGE and PROJECT_SETUP_SMOKE_OUT")
  assert.equal(Bun.version, WORKSPACE_OFFLINE_SETUP_BUN_VERSION)
  const directory = await mkdtemp(join(tmpdir(), "aboiteau-project-setup-smoke-"))
  try { await runSmoke(directory, PROJECT_SETUP_IMAGE, resolve(PROJECT_SETUP_SMOKE_OUT)) }
  finally { await rm(directory, { recursive: true, force: true }) }
}
