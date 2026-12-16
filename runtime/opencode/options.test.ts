import { Host } from "@opencode/plugin/host"
import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { runtimePaths, serverOptions, type RuntimeEnvironment } from "./options.ts"

const base: RuntimeEnvironment = {
  HOME: "/var/lib/aboiteau/state",
  XDG_DATA_HOME: "/var/lib/aboiteau/state/data",
  XDG_CONFIG_HOME: "/var/lib/aboiteau/state/config",
  XDG_CACHE_HOME: "/var/lib/aboiteau/state/cache",
  XDG_STATE_HOME: "/var/lib/aboiteau/state/state",
  TMPDIR: "/tmp/evented-test",
  OPENCODE_PASSWORD: "synthetic-test-password",
  OPENCODE_PORT: "4000",
}

describe("agent capability plugin", () => {
  test("loads only when the scoped tool token is present", () => {
    const enabled: RuntimeEnvironment = { ...base, ABOITEAU_ORIGIN: "https://aboiteau.example", ABOITEAU_CONVERSATION: "ticket-intake", ABOITEAU_TOOL_TOKEN: "scoped" }
    const content = serverOptions(enabled, runtimePaths(enabled), "2.2.5").config?.content
    expect(content).toContain("agent-capabilities")
    expect(enabled.OPENCODE_CONFIG_CONTENT).toContain("agent-capabilities")
    expect(content).not.toContain("CONTROL_TOKEN")
    const missing = { ...base, ABOITEAU_ORIGIN: "https://aboiteau.example", ABOITEAU_CONVERSATION: "ticket-intake" }
    expect(serverOptions(missing, runtimePaths(missing), "2.2.5").config?.content).toBeUndefined()
  })
})

describe("secret request plugin", () => {
  test("loads only with an explicit opt-in and a vault master key", () => {
    const key = "a".repeat(64)
    const enabled: RuntimeEnvironment = { ...base, SECRET_INTAKE: "1", VAULT_MASTER_KEY: key }
    const content = serverOptions(enabled, runtimePaths(enabled), "2.2.5").config?.content
    expect(content).toContain("secret-request")
    const noKey: RuntimeEnvironment = { ...base, SECRET_INTAKE: "1" }
    expect(serverOptions(noKey, runtimePaths(noKey), "2.2.5").config?.content).toBeUndefined()
    const notOptedIn: RuntimeEnvironment = { ...base, VAULT_MASTER_KEY: key }
    expect(serverOptions(notOptedIn, runtimePaths(notOptedIn), "2.2.5").config?.content).toBeUndefined()
  })
})

describe("G1-C synthetic fixture plugin", () => {
  test("loads only for the exact staging mode value", () => {
    const enabled: RuntimeEnvironment = { ...base, G1_SYNTHETIC_PROVIDER: "g1c-v1", OPENCODE_CONFIG_CONTENT: '{"model":"g1c-fixture/fixture"}' }
    const content = JSON.parse(serverOptions(enabled, runtimePaths(enabled), "2.4.2").config?.content ?? "{}") as { plugins?: string[] }
    expect(content.plugins?.some(plugin => basename(plugin) === "g1c-fixture")).toBe(true)
    const off: RuntimeEnvironment = { ...base, G1_SYNTHETIC_PROVIDER: "off", OPENCODE_CONFIG_CONTENT: '{"model":"example/model"}' }
    expect(serverOptions(off, runtimePaths(off), "2.4.2").config?.content).toBe(off.OPENCODE_CONFIG_CONTENT)
  })
})

describe("project config merge", () => {
  test("keeps the model and permissions while adding the bundled plugins", () => {
    const configHome = mkdtempSync(join(tmpdir(), "opencode-config-"))
    try {
      const dir = join(configHome, "opencode")
      mkdirSync(dir, { recursive: true })
      const file = join(dir, "opencode.json")
      writeFileSync(file, JSON.stringify({ model: "opencode/test", permissions: [] }))
      const env: RuntimeEnvironment = {
        ...base, HOME: configHome, XDG_CONFIG_HOME: configHome,
        XDG_DATA_HOME: join(configHome, "data"), XDG_CACHE_HOME: join(configHome, "cache"), XDG_STATE_HOME: join(configHome, "state"),
        ABOITEAU_ORIGIN: "https://aboiteau.example", ABOITEAU_CONVERSATION: "ticket-intake", ABOITEAU_TOOL_TOKEN: "scoped",
      }
      serverOptions(env, runtimePaths(env), "2.2.5")
      const written = JSON.parse(readFileSync(file, "utf8")) as { model?: string; plugins?: unknown[] }
      expect(written.model).toBe("opencode/test")
      expect(JSON.stringify(written.plugins)).toContain("agent-capabilities")
    } finally { rmSync(configHome, { recursive: true, force: true }) }
  })
})

describe("evented runtime options", () => {
  test("requires explicit absolute HOME and XDG paths confined to the trusted home", () => {
    expect(() => runtimePaths({ ...base, HOME: undefined })).toThrow()
    expect(() => runtimePaths({ ...base, XDG_DATA_HOME: "relative" })).toThrow()
    expect(() => runtimePaths({ ...base, XDG_CONFIG_HOME: "/tmp/untrusted-config" })).toThrow()
  })

  test("keeps standard OpenCode data, config and cache locations under HOME", () => {
    const paths = runtimePaths(base)
    expect(paths.data).toBe("/var/lib/aboiteau/state/data/opencode")
    expect(paths.config).toBe("/var/lib/aboiteau/state/config/opencode")
    expect(paths.cache).toBe("/var/lib/aboiteau/state/cache/opencode")
    expect(paths.state).toBe("/var/lib/aboiteau/state/state/opencode")
    expect(paths.tmp).toBe("/tmp/evented-test/opencode")
  })

  test("fixes events to persistent and limits the listener to loopback", () => {
    const paths = runtimePaths(base)
    const options = serverOptions(base, paths, "2.2.5")
    expect(options.hostname).toBe("127.0.0.1")
    expect(options.port).toBe(4000)
    expect(options.events).toEqual({ persist: true })
    expect(options.database).toEqual({ path: "/var/lib/aboiteau/state/data/opencode/opencode.db" })
    expect(options.config?.content).toBeUndefined()
  })

  test("preserves CLI environment options while rejecting an escaping database path", () => {
    const env = {
      ...base,
      OPENCODE_CONFIG_CONTENT: '{"model":"openai/gpt-4.1"}',
      OPENCODE_MODELS_URL: "https://models.example.test/catalog.json",
      OPENCODE_DISABLE_MODELS_FETCH: "true",
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_FILEWATCHER_DISABLE: "true",
      OPENCODE_DB: "alternate.db",
    }
    const options = serverOptions(env, runtimePaths(env), "2.2.5")
    expect(options.config?.content).toBe(env.OPENCODE_CONFIG_CONTENT)
    expect(options.models?.url).toBe(env.OPENCODE_MODELS_URL)
    expect(options.models?.fetch).toBe(false)
    expect(options.config?.project).toBe(false)
    expect(options.fs?.filewatcher).toBe(false)
    expect(options.database?.path).toBe("/var/lib/aboiteau/state/data/opencode/alternate.db")
    expect(() => serverOptions({ ...base, OPENCODE_DB: "/tmp/escaped.db" }, runtimePaths(base), "2.2.5")).toThrow()
  })

  test("requires a consistent password and valid loopback port", () => {
    expect(() => serverOptions({ ...base, OPENCODE_PASSWORD: undefined }, runtimePaths(base), "2.2.5")).toThrow()
    expect(() => serverOptions({ ...base, OPENCODE_SERVER_PASSWORD: "different" }, runtimePaths(base), "2.2.5")).toThrow()
    expect(() => serverOptions({ ...base, OPENCODE_PORT: "0" }, runtimePaths(base), "2.2.5")).toThrow()
  })

  test("workspace startup pins child depth while preserving scheduler and unrelated settings", () => {
    const env = { ...base, WORKSPACE: "/workspace", OPENCODE_CONFIG_CONTENT: JSON.stringify({
      automations: true, experimental: { subagent_depth: 3, other: true },
    }) }
    const content = serverOptions(env, runtimePaths(env), "2.4.2").config?.content
    expect(content).toEqual(env.OPENCODE_CONFIG_CONTENT)
    expect(JSON.parse(content ?? "{}")).toMatchObject({ automations: true, experimental: { subagent_depth: 0, other: true } })
  })

  test("resolves configured plugin directories through the pinned plugin host", () => {
    const env: RuntimeEnvironment = {
      ...base,
      WORKSPACE: "/workspace",
      OPENCODE_CONFIG_CONTENT: '{"agents":{"title":{"disabled":true}}}',
      HARNESS_FEEDBACK_REPORTERS: "one",
      HARNESS_FEEDBACK_REPOSITORY: "example/feedback",
      HARNESS_FEEDBACK_GITHUB_TOKEN: "synthetic-github-token",
      HARNESS_FEEDBACK_REPORT_TOKEN: "r".repeat(32),
      HARNESS_FEEDBACK_ORIGIN: "https://feedback.example.test",
    }
    const content = JSON.parse(serverOptions(env, runtimePaths(env), "2.2.5").config?.content ?? "{}") as { plugins?: string[] }
    expect(content.plugins?.map(directory => basename(directory))).toEqual(["repository-inspection", "startup", "harness-feedback"])
    for (const directory of content.plugins ?? []) {
      expect(statSync(directory).isDirectory()).toBe(true)
      expect(Host.resolve({ directory }).server).toEndWith("/server.ts")
    }
  })

  test("bundles the crab browser plugin only when a browser binary is configured", () => {
    const env: RuntimeEnvironment = {
      ...base,
      WORKSPACE: "/workspace",
      OPENCODE_CONFIG_CONTENT: '{"model":"example/model"}',
    }
    const plugins = (value: RuntimeEnvironment) =>
      (JSON.parse(serverOptions(value, runtimePaths(value), "2.2.5").config?.content ?? "{}") as { plugins?: string[] }).plugins ?? []
    expect(plugins(env)).toHaveLength(2)
    const browser = plugins({
      ...base, WORKSPACE: "/workspace", OPENCODE_CONFIG_CONTENT: '{"model":"example/model"}',
      CRAB_BROWSER_MCP: "/usr/local/bin/crab-mcp",
    })
    expect(browser).toHaveLength(3)
    expect(browser[2]?.endsWith("crab-browser")).toBe(true)
    expect(statSync(browser[2] ?? "").isDirectory()).toBe(true)
  })

  test("keeps the feedback investigator free of the browser plugin", () => {
    const env = {
      ...base,
      HARNESS_FEEDBACK_AGENT: "1",
      CRAB_BROWSER_MCP: "/usr/local/bin/crab-mcp",
      OPENCODE_CONFIG_CONTENT: '{"agents":{"title":{"disabled":true}}}',
    }
    const content = JSON.parse(serverOptions(env, runtimePaths(env), "2.2.5").config?.content ?? "{}") as { plugins?: string[] }
    expect(content.plugins).toBeUndefined()
  })

  test("selects the named feedback agent and preserves the accounting policy", () => {
    const env = { ...base, HARNESS_FEEDBACK_AGENT: "1", OPENCODE_CONFIG_CONTENT: '{"agents":{"title":{"disabled":true}}}' }
    const content = JSON.parse(serverOptions(env, runtimePaths(env), "2.2.5").config?.content ?? "{}")
    expect(content).toMatchObject({ default_agent: "harness-feedback", agents: {
      title: { disabled: true }, "harness-feedback": {
        mode: "primary", permissions: [{ action: "shell", resource: "*", effect: "deny" }],
        system: expect.stringContaining("read, grep, and glob"),
      },
    } })
    expect(content.permissions).toBeUndefined()
    expect(content.plugins).toBeUndefined()
  })
})
