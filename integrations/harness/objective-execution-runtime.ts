import { OpenCode } from "@opencode/client"
import { mkdir } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { createServer } from "node:net"
import { once } from "node:events"

interface LocalRuntime {
  home: string
  root: string
  config: object
  signal?: AbortSignal
}

async function reservePort() {
  const listener = createServer()
  listener.listen(0, "127.0.0.1")
  await once(listener, "listening")
  const address = listener.address()
  listener.close()
  if (!address || typeof address === "string") throw new Error("No loopback address")
  return address.port
}

function isolated(home: string) {
  return {
    PATH: "/usr/bin:/bin:/usr/local/bin", HOME: home, TMPDIR: join(home, "tmp"),
    XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"),
    OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_FILEWATCHER: "1",
    OPENCODE_DISABLE_FFF: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file",
  }
}

/** Only trusted fixtures supply config, workspace and disposable home. */
export async function startRuntime({ home, root, config, signal }: LocalRuntime) {
  if (!isAbsolute(home) || !isAbsolute(root) || home === root) throw new Error("Invalid runtime paths")
  await mkdir(join(home, "tmp"), { recursive: true, mode: 0o700 })
  const port = await reservePort()
  signal?.throwIfAborted()
  const password = crypto.randomUUID()
  const entrypoint = join(import.meta.dir, "../../runtime/opencode/server.ts")
  const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", entrypoint], {
    cwd: root, stdin: "ignore", stdout: "pipe", stderr: "ignore",
    env: { ...isolated(home), OPENCODE_PORT: String(port), OPENCODE_PASSWORD: password,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  })
  const kill = () => child.kill("SIGKILL")
  signal?.addEventListener("abort", kill, { once: true })
  const close = async () => {
    signal?.removeEventListener("abort", kill)
    if (child.exitCode === null) child.kill("SIGTERM")
    const stop = setTimeout(() => child.kill("SIGKILL"), 3000)
    try { await child.exited } finally { clearTimeout(stop) }
  }
  const deadline = setTimeout(() => child.kill("SIGKILL"), 30_000)
  try {
    let line = ""
    for await (const bytes of child.stdout) {
      line += new TextDecoder().decode(bytes)
      if (line.length > 8192) break
      if (!line.includes("OpenCode server ready")) continue
      const baseUrl = "http://127.0.0.1:" + port
      const authorization = "Basic " + Buffer.from("opencode:" + password).toString("base64")
      const reconnect = () => OpenCode.make({ baseUrl, headers: { authorization } })
      return { client: reconnect(), reconnect, close }
    }
    throw new Error("Pinned OpenCode runtime did not become ready")
  } catch (error) {
    await close()
    throw error
  } finally { clearTimeout(deadline) }
}
