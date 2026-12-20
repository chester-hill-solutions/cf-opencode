import assert from "node:assert/strict"
import { boundedDockerRunner } from "./workspace-check-docker"

const docker = boundedDockerRunner()
async function dock(...args: string[]) {
  const result = await docker(args, { timeoutMs: 45_000 })
  if (result.exitCode !== 0 || result.timedOut || result.outputExceeded) throw new Error(`Delegation guest ${args[0]} failed`)
  return new TextDecoder().decode(result.stdout).trim()
}

// Only the control plane and native workspace are real. The deterministic
// agent writes the accepted message ID, never caller text or a supplied path.
export async function delegationGuest() {
  const image = await dock("image", "inspect", "cf-opencode:smoke", "--format", "{{.Id}}")
  assert.match(image, /^sha256:[a-f0-9]{64}$/)
  const token = crypto.randomUUID()
  const id = await dock("run", "--pull=never", "-d", "--network=none", "-e", `CONTROL_TOKEN=${token}`,
    "-e", "OPENCODE_DISABLE_MODELS_FETCH=true", image)
  assert.match(id, /^[a-f0-9]{64}$/)
  const close = () => dock("rm", "-f", id)
  const agent = (...args: string[]) => dock("exec", "--user", "1001:1001", "--workdir", "/workspace", id, "env", "-u", "CONTROL_TOKEN", ...args)
  const identity = () => dock("exec", id, "jq", "-er", ".workspace_id", "/var/lib/aboiteau/state/stow/identity.json")
  let original: string | undefined
  async function control(path: string) {
    const raw = await dock("exec", id, "curl", "-fsS", "--max-time", "40", "-H", `authorization: Bearer ${token}`,
      "-H", "content-type: application/json", ...(path === "/status" ? [] : ["-d", "{}"]), "http://127.0.0.1:4001" + path)
    return JSON.parse(raw)
  }
  try {
    assert.equal(await dock("inspect", "--format", "{{.HostConfig.NetworkMode}} {{len .Mounts}}", id), "none 0")
    await dock("exec", id, "curl", "-fsS", "--retry", "10", "--retry-connrefused", "--retry-delay", "1", "--max-time", "2", "http://127.0.0.1:4001/health")
    assert.equal((await control("/status")).initialized, false)
    await dock("exec", id, "test", "!", "-e", "/var/lib/aboiteau/state/stow/identity.json")
    await control("/configure")
    return {
      close,
      status: () => control("/status"),
      async start() {
        const proof = await control("/start")
        assert.ok(proof.ok && proof.eventPersistence && !proof.workspaceRepository)
        original ??= await identity()
        assert.ok(original)
        assert.equal(await identity(), original)
        return proof
      },
      async accept(message: string) {
        assert.ok(original)
        await agent("sh", "-ec", 'test ! -e .git; set -C; printf %s "$1" > delegation.txt', "fixture", message)
      },
      async verify(message: string) {
        assert.equal(await identity(), original)
        assert.equal(await agent("cat", "delegation.txt"), message)
        await agent("test", "!", "-e", ".git")
        console.log(`Delegation native workspace: ${image}, same Stow identity and accepted message, no checkout`)
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}
