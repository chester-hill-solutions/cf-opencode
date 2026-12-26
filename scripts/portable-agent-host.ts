import { makeClient } from "../src/opencode"
import type { StandaloneProviderDispatch } from "./standalone-session-recovery"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { once } from "node:events"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createGitProxyGrant, type GitOperation } from "../src/git-egress"
import { providerProxyConfig, type ProviderProxyConfig } from "../src/provider-proxy-config"
import { localGitProxy } from "./portable-git-proxy"
import { localProviderProxy } from "./portable-provider-proxy"

export interface PortableAgentRuntimeContext {
  root: string
  model: string
  config: ProviderProxyConfig
  configPath: string
  env: Record<string, string>
  providerBase: string
  providerAlias: string
  gitBase: string
  gitToken: string
  gitOperation: GitOperation
  gitRepository?: string
}

// This port stays with the trusted launcher. Only the original session and
// message can run; the runtime password and general SDK never leave it.
function scopedSession(client: ReturnType<typeof makeClient>, root: string, alias: string, owner: StandaloneProviderDispatch) {
  const { sessionID } = owner
  return {
    async prompt(text: string) {
      if (!owner.beginPrompt(text)) throw new Error("Inactive or consumed prompt")
      const session = await client.session.create({ id: sessionID, location: { directory: root }, title: "Scoped task",
        model: { providerID: "aboiteau-proxy", id: alias } })
      if (session.id !== sessionID || !owner.active()) throw new Error("Invalid prompt owner")
      await client.session.prompt({ sessionID, text, delivery: "queue", id: `msg_${owner.operationID}` })
    },
    context: () => client.session.context({ sessionID }),
    log: () => client.experimental.session.log({ sessionID, after: 0, follow: true }),
  }
}

export interface PortableAgentRuntimeHandle {
  session?: ReturnType<typeof scopedSession>
  close(): Promise<void>
  finished?: Promise<unknown>
}

export type PortableAgentRuntimeLauncher = (context: PortableAgentRuntimeContext) => PortableAgentRuntimeHandle | Promise<PortableAgentRuntimeHandle>

export interface PortableAgentHostOptions {
  providerDispatch?: StandaloneProviderDispatch
  alias?: string
  configPath?: string
  conversationID?: string
  gitOperation?: GitOperation
  gitRepository?: string
  runtime?: PortableAgentRuntimeLauncher
}

export interface PortableAgentHost {
  session?: ReturnType<typeof scopedSession>
  model: string
  config: ProviderProxyConfig
  configPath: string
  env: Record<string, string>
  providerBase: string
  providerAlias: string
  gitBase: string
  gitToken: string
  gitOperation: GitOperation
  gitRepository?: string
  finished?: Promise<unknown>
  close(): Promise<void>
}

function credentialConfigured(valueName: string, fileEnvName: string): boolean {
  return Boolean(process.env[valueName] || process.env[fileEnvName])
}

function preflight(): void {
  if (!credentialConfigured("ABOITEAU_PROVIDER_CREDENTIAL", "ABOITEAU_PROVIDER_CREDENTIAL_FILE")) {
    throw new Error("Portable agent host requires provider credentials (ABOITEAU_PROVIDER_CREDENTIAL or _FILE)")
  }
  if (!process.env.ABOITEAU_PROVIDER_UPSTREAM) throw new Error("Portable agent host requires ABOITEAU_PROVIDER_UPSTREAM")
  if (!credentialConfigured("ABOITEAU_GIT_CREDENTIAL", "ABOITEAU_GIT_CREDENTIAL_FILE")) {
    throw new Error("Portable agent host requires git credentials (ABOITEAU_GIT_CREDENTIAL or _FILE)")
  }
}

function sensitiveEnvironment(name: string): boolean {
  return /^ABOITEAU_(?:PROVIDER|GIT)_/.test(name) ||
    /(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY)/i.test(name) ||
    /^GIT_CONFIG_(?:KEY|VALUE)_/.test(name)
}

/** Build the only environment a runtime child receives: inherited non-secret
 * values plus loopback bases and scoped grants, never operator credentials. */
function runtimeEnvironment(config: ProviderProxyConfig, configPath: string, gitBase: string, gitToken: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (typeof value === "string" && !sensitiveEnvironment(name)) env[name] = value
  }
  env.OPENCODE_CONFIG = configPath
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
  env.OPENCODE_CONFIG_PROJECT_DISABLE = "1"
  env.OPENCODE_DISABLE_MODELS_FETCH = "1"
  env.GIT_PROXY_BASE_URL = gitBase
  env.GIT_PROXY_TOKEN = gitToken
  return env
}

async function reservePort(): Promise<number> {
  const listener = createServer()
  listener.listen(0, "127.0.0.1")
  await once(listener, "listening")
  const address = listener.address()
  listener.close()
  if (!address || typeof address === "string") throw new Error("No loopback address")
  return address.port
}

async function waitForReady(stdout: ReadableStream<Uint8Array>, kill: () => void): Promise<void> {
  const reader = stdout.getReader()
  const decoder = new TextDecoder()
  const deadline = setTimeout(kill, 30_000)
  let line = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      line += decoder.decode(value, { stream: true })
      if (line.length > 8192) break
      if (line.includes("OpenCode server ready")) return
    }
    throw new Error("Portable runtime did not become ready")
  } finally {
    clearTimeout(deadline)
    reader.releaseLock()
  }
}

async function defaultRuntime(context: PortableAgentRuntimeContext, owner?: StandaloneProviderDispatch): Promise<PortableAgentRuntimeHandle> {
  const home = mkdtempSync(join(tmpdir(), "aboiteau-agent-runtime-"))
  const entrypoint = process.env.ABOITEAU_AGENT_RUNTIME_ENTRYPOINT ?? join(import.meta.dir, "../runtime/opencode/server.ts")
  let child: ReturnType<typeof Bun.spawn> | undefined
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    try {
      if (child && child.exitCode === null) {
        child.kill("SIGTERM")
        const stop = setTimeout(() => { if (child && child.exitCode === null) child.kill("SIGKILL") }, 3_000)
        try { await child.exited } finally { clearTimeout(stop) }
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })()
  try {
    const directories = ["tmp", "data", "config", "cache", "state"]
    for (const directory of directories) mkdirSync(join(home, directory), { recursive: true, mode: 0o700 })
    const port = await reservePort()
    const password = crypto.randomUUID()
    const env: Record<string, string> = {
      ...context.env,
      HOME: home,
      TMPDIR: join(home, "tmp"),
      XDG_DATA_HOME: join(home, "data"),
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_CACHE_HOME: join(home, "cache"),
      XDG_STATE_HOME: join(home, "state"),
      OPENCODE_PORT: String(port),
      OPENCODE_PASSWORD: password,
    }
    const spawned = Bun.spawn([process.execPath, "--no-env-file", "--no-install", entrypoint], {
      cwd: context.root, env, stdin: "ignore", stdout: "pipe", stderr: "ignore",
    })
    if (!spawned.stdout || typeof spawned.stdout === "number") throw new Error("Portable runtime stdout unavailable")
    child = spawned
    await waitForReady(spawned.stdout, () => { child?.kill("SIGKILL") })
    if (!owner) return { close, finished: spawned.exited }
    const client = makeClient((input, init) => {
      if (closing || spawned.exitCode !== null || !owner.active()) throw new Error("Inactive prompt owner")
      const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
      const url = new URL(request.url)
      url.host = `127.0.0.1:${port}`
      return fetch(url, { method: request.method, headers: request.headers, body: request.body,
        redirect: "error", signal: AbortSignal.timeout(20_000) })
    }, password)
    return { close, finished: spawned.exited, session: scopedSession(client, context.root, context.providerAlias, owner) }
  } catch (error) {
    await close()
    throw error
  }
}

interface HostResources {
  runtime: PortableAgentRuntimeHandle
  provider: Awaited<ReturnType<typeof localProviderProxy>>
  git: ReturnType<typeof localGitProxy>
  configPath: string
  tempDirectory?: string
}

function createHostClose(resources: HostResources): () => Promise<void> {
  let closing: Promise<void> | undefined
  return () => closing ??= (async () => {
    const errors: unknown[] = []
    const attempt = async (action: () => Promise<void> | void) => {
      try { await action() } catch (error) { errors.push(error) }
    }
    await attempt(() => resources.runtime.close())
    await attempt(() => resources.provider.close())
    await attempt(() => resources.git.close())
    await attempt(() => rmSync(resources.configPath, { force: true }))
    if (resources.tempDirectory) {
      const directory = resources.tempDirectory
      await attempt(() => rmSync(directory, { recursive: true, force: true }))
    }
    if (errors.length) throw new AggregateError(errors, "Portable agent host cleanup failed")
  })()
}

function resolvedOptions(options: PortableAgentHostOptions) {
  const conversationID = options.conversationID ?? "portable-agent"
  if (options.providerDispatch && !options.providerDispatch.active()) throw new Error("Invalid provider activation")
  if (("conversationID" in options || "providerDispatch" in options) && options.providerDispatch?.conversationID !== conversationID) {
    throw new Error("Provider dispatch belongs to a different conversation")
  }
  return {
    alias: options.alias ?? "portable",
    conversationID,
    gitOperation: options.gitOperation ?? "fetch",
    gitRepository: options.gitRepository,
  }
}

interface FailedStart {
  provider?: Awaited<ReturnType<typeof localProviderProxy>>
  git?: ReturnType<typeof localGitProxy>
  configPath?: string
  wroteConfig: boolean
  tempDirectory?: string
}

async function cleanupFailedStart(failed: FailedStart): Promise<void> {
  if (failed.provider) await failed.provider.close().catch(() => {})
  if (failed.git) await failed.git.close().catch(() => {})
  if (failed.wroteConfig && failed.configPath) rmSync(failed.configPath, { force: true })
  if (failed.tempDirectory) rmSync(failed.tempDirectory, { recursive: true, force: true })
}

/** Compose the loopback provider and git proxies with one scoped runtime.
 * Fails closed before starting either listener when credentials are absent. */
export async function startPortableAgentHost(root: string, options: PortableAgentHostOptions = {}): Promise<PortableAgentHost> {
  const { alias, conversationID, gitOperation, gitRepository } = resolvedOptions(options)
  preflight()
  let providerProxy: Awaited<ReturnType<typeof localProviderProxy>> | undefined
  let gitProxy: ReturnType<typeof localGitProxy> | undefined
  let tempDirectory: string | undefined
  let configPath = options.configPath
  let wroteConfig = false
  try {
    providerProxy = await localProviderProxy(root, alias, options.providerDispatch)
    const provider = providerProxy
    gitProxy = localGitProxy(root, options.providerDispatch)
    const git = gitProxy
    const gitGrant = await createGitProxyGrant(conversationID, gitOperation,
      gitRepository === undefined ? {} : { repository: gitRepository })
    git.use(gitGrant.scope)
    const config = providerProxyConfig(alias, provider.token)
    if (!configPath) {
      tempDirectory = mkdtempSync(join(tmpdir(), "aboiteau-agent-host-"))
      configPath = join(tempDirectory, "opencode.json")
    }
    writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 })
    chmodSync(configPath, 0o600)
    wroteConfig = true
    const env = runtimeEnvironment(config, configPath, git.base, gitGrant.token)
    const context: PortableAgentRuntimeContext = {
      root, model: config.model, config, configPath, env,
      providerBase: provider.base, providerAlias: provider.alias,
      gitBase: git.base, gitToken: gitGrant.token, gitOperation,
      ...(gitRepository ? { gitRepository } : {}),
    }
    const runtime = options.runtime ? await options.runtime(context) : await defaultRuntime(context, options.providerDispatch)
    const close = createHostClose({ runtime, provider, git, configPath, tempDirectory })
    return {
      model: config.model, config, configPath, env,
      providerBase: provider.base, providerAlias: provider.alias,
      gitBase: git.base, gitToken: gitGrant.token, gitOperation,
      ...(gitRepository ? { gitRepository } : {}),
      ...(runtime.session ? { session: runtime.session } : {}),
      ...(runtime.finished ? { finished: runtime.finished } : {}),
      close,
    }
  } catch (error) {
    await cleanupFailedStart({ provider: providerProxy, git: gitProxy, configPath, wroteConfig, tempDirectory })
    throw error
  }
}

async function launch(): Promise<void> {
  const [root, configPath, extra] = process.argv.slice(2)
  if (!root || extra !== undefined) throw new Error("Usage: bun scripts/portable-agent-host.ts CHECKOUT_ROOT [CONFIG_PATH]")
  const host = await startPortableAgentHost(root, configPath ? { configPath } : {})
  process.stdout.write(JSON.stringify({
    providerBase: host.providerBase, providerAlias: host.providerAlias, gitBase: host.gitBase, configPath: host.configPath,
  }) + "\n")
  const stop = () => { void host.close().then(() => process.exit(0), () => process.exit(1)) }
  process.once("SIGTERM", stop)
  process.once("SIGINT", stop)
  if (host.finished) await host.finished.finally(stop)
}

if (import.meta.main) await launch()
