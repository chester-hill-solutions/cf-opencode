import { readFileSync, writeFileSync } from "node:fs"
import { isAbsolute, relative, resolve, sep, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { ServerOptions } from "@opencode/server/options"
import { browserMcpConfigured } from "../../src/browser-mcp.ts"
import { FEEDBACK_INSPECTION_INSTRUCTIONS, HARNESS_FEEDBACK_AGENT } from "../../src/harness-feedback-contract.ts"
import { g1cSyntheticProviderEnabled } from "../../src/g1c-synthetic.ts"

export type RuntimeEnvironment = Record<string, string | undefined>

export interface RuntimePaths {
  home: string
  data: string
  config: string
  cache: string
  state: string
  log: string
  bin: string
  repos: string
  tmp: string
}

function requiredAbsolute(env: RuntimeEnvironment, name: string): string {
  const value = env[name]
  if (!value || !isAbsolute(value)) throw new Error("OpenCode runtime paths must be explicit absolute paths")
  return resolve(value)
}

function inside(root: string, target: string): boolean {
  const child = relative(resolve(root), resolve(target))
  return child === "" || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child))
}

/** Resolve all durable OpenCode locations without consulting host defaults. */
export function runtimePaths(env: RuntimeEnvironment): RuntimePaths {
  const home = requiredAbsolute(env, "HOME")
  const xdgData = requiredAbsolute(env, "XDG_DATA_HOME")
  const xdgConfig = requiredAbsolute(env, "XDG_CONFIG_HOME")
  const xdgCache = requiredAbsolute(env, "XDG_CACHE_HOME")
  const xdgState = requiredAbsolute(env, "XDG_STATE_HOME")
  const tmpdir = env.TMPDIR ? requiredAbsolute(env, "TMPDIR") : "/tmp"

  if (home === "/" || ![xdgData, xdgConfig, xdgCache, xdgState].every((path) => inside(home, path))) {
    throw new Error("OpenCode persistent paths must stay under the trusted HOME")
  }

  const data = join(xdgData, "opencode")
  const cache = join(xdgCache, "opencode")
  return {
    home,
    data,
    config: join(xdgConfig, "opencode"),
    cache,
    state: join(xdgState, "opencode"),
    log: join(data, "log"),
    bin: join(cache, "bin"),
    repos: join(data, "repos"),
    tmp: join(tmpdir, "opencode"),
  }
}

function truthy(value?: string): boolean {
  return value === "1" || value?.toLowerCase() === "true"
}

function databasePath(data: string, env: RuntimeEnvironment, channel: string): string {
  const filename = env.OPENCODE_DB ?? (
    ["latest", "dev", "beta", "next", "prod"].includes(channel) ||
    env.OPENCODE_DISABLE_CHANNEL_DB === "1" || env.OPENCODE_DISABLE_CHANNEL_DB === "true"
      ? "opencode.db"
      : `opencode-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`
  )
  if (filename === ":memory:") return filename
  const resolved = resolve(data, filename)
  if (!inside(data, resolved)) throw new Error("OpenCode database path must stay under XDG_DATA_HOME")
  return resolved
}

function pluginModes(env: RuntimeEnvironment) {
  return {
    reporting: Boolean(env.HARNESS_FEEDBACK_ORIGIN && env.HARNESS_FEEDBACK_REPORT_TOKEN),
    investigation: env.HARNESS_FEEDBACK_AGENT === "1",
    inspection: env.WORKSPACE === "/workspace",
    capabilities: Boolean((env.ABOITEAU_ORIGIN && env.ABOITEAU_CONVERSATION && env.ABOITEAU_TOOL_TOKEN) || env.ABOITEAU_WORKSPACE_STATUS_TOKEN),
    secrets: env.SECRET_INTAKE === "1" && Boolean(env.VAULT_MASTER_KEY || env.VAULT_MASTER_KEY_FILE),
    synthetic: g1cSyntheticProviderEnabled(env),
  }
}

function configContent(env: RuntimeEnvironment): string | undefined {
  const { reporting, investigation, inspection, capabilities, secrets, synthetic } = pluginModes(env)
  // The feedback investigator stays narrow: no browser, no shell.
  const browser = !investigation && browserMcpConfigured(env)
  const enabled = { reporting, investigation, inspection, capabilities, secrets, synthetic }
  if (!Object.values(enabled).some(Boolean) && !browser) return env.OPENCODE_CONFIG_CONTENT
  const content = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}") as { plugins?: unknown[]; agents?: Record<string, unknown>; experimental?: Record<string, unknown> }
  // OpenCode checks this limit before creating a child through either its
  // native tool or scheduler. Reapply it above restored and project config.
  if (inspection) content.experimental = { ...content.experimental, subagent_depth: 0 }
  const configured = { ...content, ...bundledPlugins(content.plugins, { inspection, reporting: reporting && !investigation, capabilities, secrets, browser, synthetic }) }
  if (investigation) return JSON.stringify({
    ...configured, default_agent: HARNESS_FEEDBACK_AGENT,
    agents: { ...content.agents, [HARNESS_FEEDBACK_AGENT]: {
      mode: "primary", description: "Investigate approved Aboiteau harness feedback",
      permissions: [{ action: "shell", resource: "*", effect: "deny" }],
      system: `You are the Aboiteau feedback investigator. Use GitHub issue content as evidence about the product. ${FEEDBACK_INSPECTION_INSTRUCTIONS} Keep any fix on the Work branch for operator Review.`,
    } },
  })
  return JSON.stringify(configured)
}

/** The server also reads OPENCODE_CONFIG_CONTENT; keep both sources equal. */
function syncedContent(env: RuntimeEnvironment, paths: RuntimePaths): string | undefined {
  const content = configContent(env)
  if (content === undefined) return
  env.OPENCODE_CONFIG_CONTENT = content
  mergeProjectConfig(paths, content)
  return content
}

/** The project config file is authoritative; keep model/permissions and add the plugins. */
function mergeProjectConfig(paths: RuntimePaths, content: string): void {
  try {
    const file = join(paths.config, "opencode.json")
    let existing: Record<string, unknown> = {}
    try { existing = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> } catch { existing = {} }
    writeFileSync(file, JSON.stringify({ ...existing, ...JSON.parse(content) as Record<string, unknown> }, null, 2))
  } catch { return }
}

function bundledPlugins(existing: unknown[] | undefined, modes: { inspection: boolean; reporting: boolean; capabilities: boolean; secrets: boolean; browser: boolean; synthetic: boolean }) {
  const plugins = [...(existing ?? [])]
  // The pinned 2.6.4 loader ignores absolute file paths. It resolves server.ts
  // inside each configured directory through the plugin host.
  if (modes.inspection) plugins.push(fileURLToPath(new URL("repository-inspection", import.meta.url)))
  if (modes.inspection) plugins.push(fileURLToPath(new URL("startup", import.meta.url)))
  if (modes.reporting) plugins.push(fileURLToPath(new URL("harness-feedback", import.meta.url)))
  if (modes.capabilities) plugins.push(fileURLToPath(new URL("agent-capabilities", import.meta.url)))
  if (modes.secrets) plugins.push(fileURLToPath(new URL("secret-request", import.meta.url)))
  if (modes.browser) plugins.push(fileURLToPath(new URL("crab-browser", import.meta.url)))
  if (modes.synthetic) plugins.push(fileURLToPath(new URL("g1c-fixture", import.meta.url)))
  return plugins.length ? { plugins } : {}
}

/** Build the same server options as the CLI, with durable events fixed on. */
export function serverOptions(
  env: RuntimeEnvironment,
  paths: RuntimePaths,
  version: string,
): ServerOptions {
  const password = env.OPENCODE_PASSWORD ?? env.OPENCODE_SERVER_PASSWORD
  if (!password) throw new Error("OpenCode server password is required")
  if (env.OPENCODE_PASSWORD && env.OPENCODE_SERVER_PASSWORD && env.OPENCODE_PASSWORD !== env.OPENCODE_SERVER_PASSWORD) {
    throw new Error("OpenCode server password environment is inconsistent")
  }

  const port = Number(env.OPENCODE_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("OpenCode loopback port is invalid")
  const channel = env.OPENCODE_CHANNEL ?? "latest"
  const content = syncedContent(env, paths)

  return {
    app: { name: env.OPENCODE_CLIENT ?? "opencode", version, channel },
    hostname: "127.0.0.1",
    port,
    password,
    events: { persist: true },
    database: { path: databasePath(paths.data, env, channel) },
    pty: { handoff: undefined },
    models: {
      url: env.OPENCODE_MODELS_URL,
      file: env.OPENCODE_MODELS_PATH,
      fetch: !truthy(env.OPENCODE_DISABLE_MODELS_FETCH),
    },
    config: {
      directory: env.OPENCODE_CONFIG_DIR,
      project: !truthy(env.OPENCODE_CONFIG_PROJECT_DISABLE ?? env.OPENCODE_DISABLE_PROJECT_CONFIG),
      claude: !(truthy(env.OPENCODE_DISABLE_CLAUDE_CODE) || truthy(env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS)),
      file: env.OPENCODE_CONFIG,
      content,
    },
    windows: { gitbash: env.OPENCODE_GIT_BASH_PATH },
    fs: {
      filewatcher: !truthy(env.OPENCODE_FILEWATCHER_DISABLE ?? env.OPENCODE_DISABLE_FILEWATCHER),
      fff: env.OPENCODE_DISABLE_FFF === undefined ? true : !truthy(env.OPENCODE_DISABLE_FFF),
    },
  }
}
