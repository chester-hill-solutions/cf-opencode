// Operator-run gate. Treat candidate commits strictly as data. Execute the
// trusted checkout's fixtures only, against immutable Linux x64 image IDs.
import { randomBytes } from "node:crypto"
import { z } from "zod"

type Run = (command: string[], env?: Record<string, string>) => string
const sha = /^[0-9a-f]{40}$/
const digest = /^sha256:[0-9a-f]{64}$/
const config = "wrangler.jsonc"
const imageInputs = [
  ".github/workflows/image.yml", ".dockerignore", "Dockerfile", "entrypoint.sh", "control-*.ts", "workspace-*.ts",
  "stow-workspace.ts", "blood/backend/aboiteau_backend.wasm", "src", "runtime/opencode", "vendor/crab-mcp", "scripts/build-crab-mcp.sh", "scripts/portability",
  "package.json", "bun.lock",
]

const image = z.object({ image: z.string() })
const wrangler = z.object({
  account_id: z.string().regex(/^[0-9a-f]{32}$/),
  containers: z.array(z.object({ class_name: z.string(), images: z.unknown() })),
})

function images(text: string) {
  const { account_id: account, containers } = wrangler.parse(Bun.JSONC.parse(text))
  const [conversation, duplicate] = containers.filter(item => item.class_name === "Conversation")
  if (!conversation || duplicate) throw new Error("Expected one Conversation container")
  const pair = z.strictObject({ base: image, evented: image }).parse(conversation.images)
  const prefix = `registry.cloudflare.com/${account}/cf-opencode-conversation-`
  const pin = pair.base.image.slice((prefix + "base@").length)
  if (!digest.test(pin) || pair.base.image !== prefix + "base@" + pin || pair.evented.image !== prefix + "evented@" + pin) {
    throw new Error("Expected matching base and evented digests in their respective repositories")
  }
  return { digest: pin, base: pair.base.image, evented: pair.evented.image }
}

export function imageProposal(commit: string, run: Run) {
  if (!sha.test(commit)) throw new Error("Supply the full repin PR commit SHA")
  const source = run(["git", "show", "-s", "--format=%P", commit])
  if (!sha.test(source)) throw new Error("Repin must have exactly one source parent")
  run(["git", "merge-base", "--is-ancestor", source, "HEAD"])
  const changes = run(["git", "diff", "--name-only", source, commit])
  if (changes !== config) throw new Error("Repin must change only wrangler.jsonc")
  if (run(["git", "diff", "--name-only", source, "HEAD", "--", config, ...imageInputs])) {
    throw new Error("Source pins or conversation build inputs changed since this proposal")
  }
  const original = run(["git", "show", source + ":" + config])
  const proposed = run(["git", "show", commit + ":" + config])
  const current = images(original), candidate = images(proposed)
  const expected = original.replace(current.base, candidate.base).replace(current.evented, candidate.evented)
  if (current.digest === candidate.digest || expected !== proposed || original.replaceAll(current.digest, candidate.digest) !== proposed) {
    throw new Error("Expected a digest-only change to both image pins")
  }
  return { commit, source, current, candidate }
}

function pullImage(ref: string, run: Run) {
  run(["docker", "pull", "--platform", "linux/amd64", ref])
  const result = run(["docker", "image", "inspect", ref, "--format", "{{.Id}} {{.Os}}/{{.Architecture}} {{json .RepoDigests}}"])
  const [id, platform, ...rest] = result.split(" ")
  if (!id || !digest.test(id) || platform !== "linux/amd64") throw new Error("Unexpected local image ID or architecture")
  const names: unknown = JSON.parse(rest.join(" "))
  if (!Array.isArray(names) || !names.includes(ref)) throw new Error("Docker missed the requested repository digest")
  return id
}

function pullPair(pair: ReturnType<typeof images>, run: Run) {
  const id = pullImage(pair.base, run)
  if (pullImage(pair.evented, run) !== id) throw new Error("Base and evented resolved to different local images")
  return { ...pair, id }
}

export function qualifyImages(commit: string, run: Run) {
  const proposal = imageProposal(commit, run)
  const revision = run(["git", "rev-parse", "HEAD"])
  if (!sha.test(revision)) throw new Error("Cannot identify the qualification revision")
  if (run(["git", "status", "--porcelain", "--", "scripts", "runtime/opencode"])) {
    throw new Error("Run from a clean, trusted copy of the verification scripts and runtime")
  }
  const endpoint = run(["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"])
  if (!endpoint.startsWith("unix:///")) throw new Error("Use a local Docker socket on the verification host")
  const host = run(["docker", "info", "--format", "{{.OSType}}/{{.Architecture}}"])
  if (!/^linux\/(x86_64|amd64)$/.test(host)) throw new Error("Use a native Linux x64 Docker daemon")
  const current = pullPair(proposal.current, run)
  const candidate = pullPair(proposal.candidate, run)
  if (current.id === candidate.id) throw new Error("Upgrade and rollback require distinct local images")
  run(["bash", "scripts/smoke-container.sh", "--existing-image", candidate.id], {
    CONTROL_TOKEN: randomBytes(32).toString("hex"),
  })
  run(["bash", "scripts/smoke-turn-loss.sh", candidate.id])
  const transition = (from: string, to: string) => run(["bash", "scripts/smoke-evented-runtime.sh"], {
    SOURCE_EVENTED: "1", LEGACY_IMAGE: from, EVENTED_IMAGE: to,
  })
  transition(current.id, candidate.id)
  transition(candidate.id, current.id)
  return { ...proposal, revision, current, candidate, platform: "linux/amd64", coldRestore: true, midTurnRestore: true, upgrade: true, rollback: true }
}

function execute(command: string[], env: Record<string, string> = {}) {
  const { PATH, HOME, TMPDIR, DOCKER_CONFIG, DOCKER_CONTEXT } = process.env
  console.error("Verifying", command.join(" "))
  const result = Bun.spawnSync(command, {
    cwd: import.meta.dir + "/..",
    env: { PATH, HOME, TMPDIR, DOCKER_CONFIG, DOCKER_CONTEXT, ...env },
    stdout: "pipe", stderr: "pipe",
  })
  if (!result.success) throw new Error(`Verification failed at ${command.join(" ")} (exit ${result.exitCode})`)
  return result.stdout.toString().trimEnd()
}

if (import.meta.main) {
  const [commit, extra] = Bun.argv.slice(2)
  if (!commit || extra) throw new Error("Usage: bun --no-env-file scripts/qualify-conversation-images.ts <repin-commit-sha>")
  console.log(JSON.stringify(qualifyImages(commit, execute), null, 2))
}
