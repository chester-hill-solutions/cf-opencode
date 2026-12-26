import { describe, expect, test } from "bun:test"
import { buildOpencodeEnv, buildStowEnv, cloneArgs } from "../control-server"
import { gitCloneEnvironment } from "../src/git-clone-env"
import { ACCOUNTING_POLICY_CONTENT } from "../src/accounting-policy"
import type { WorkspaceReadiness } from "../stow-workspace"

const readiness: WorkspaceReadiness = {
  version: 1,
  workspace_id: "ws_test_01",
  root: "/workspace",
  working_directory: "/workspace",
  registry_dir: "/var/lib/aboiteau/state/stow/registry",
  bucket: "aboiteau-workspace",
  endpoint: "http://127.0.0.1:45678/",
  region: "local-test-region",
  access_key_id: "synthetic-access-id",
  secret_access_key: "synthetic-secret-key",
}

describe("buildOpencodeEnv", () => {
  test("passes only the allowlisted environment to OpenCode", () => {
    const env = buildOpencodeEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/agent",
        LANG: "en_US.UTF-8",
        CONTROL_TOKEN: "control-secret",
        OPERATOR_TOKEN: "operator-secret",
        OPENAI_API_KEY: "synthetic-upstream-marker",
        ANTHROPIC_API_KEY: "synthetic-upstream-marker",
        GITHUB_TOKEN: "synthetic-upstream-marker",
        SLACK_BOT_TOKEN: "xoxb-secret",
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ compaction: { background: true } }),
      },
      "opencode-password",
      readiness,
    )

    expect(env.PATH).toBe("/usr/bin")
    expect(env.HOME).toBe("/home/agent")
    expect(env.LANG).toBe("en_US.UTF-8")
    expect(env.OPENCODE_PASSWORD).toBe("opencode-password")
    expect(env.OPENCODE_SERVER_PASSWORD).toBe("opencode-password")
    expect(env.OPENCODE_CONFIG_CONTENT).toBe(ACCOUNTING_POLICY_CONTENT)
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}")).toEqual({
      compaction: { background: false },
      agents: { title: { disabled: true } },
    })
    expect(env.OPENCODE_CONFIG_CONTENT).not.toContain('"background":true')
    expect(env.CONTROL_TOKEN).toBeUndefined()
    expect(env.OPERATOR_TOKEN).toBeUndefined()
    expect(JSON.stringify(env)).not.toContain("synthetic-upstream-marker")
    expect(env.SLACK_BOT_TOKEN).toBeUndefined()
    expect(env.S3_ENDPOINT).toBe(readiness.endpoint)
    expect(env.S3_REGION).toBe(readiness.region)
    expect(env.S3_BUCKET).toBe(readiness.bucket)
    expect(env.S3_ACCESS_KEY_ID).toBe(readiness.access_key_id)
    expect(env.S3_SECRET_ACCESS_KEY).toBe(readiness.secret_access_key)
  })

  test("forwards only the scoped agent tool identity", async () => {
    const { agentToolToken } = await import("../src/agent-tool-token")
    const env = buildOpencodeEnv({
      PATH: "/usr/bin", HOME: "/home/agent", CONTROL_TOKEN: "control-secret",
      ABOITEAU_ORIGIN: "https://aboiteau.example", ABOITEAU_CONVERSATION: "ticket-intake",
      ABOITEAU_TOOL_TOKEN: agentToolToken("control-secret"),
    }, "pw", readiness)
    expect(env.ABOITEAU_ORIGIN).toBe("https://aboiteau.example")
    expect(env.ABOITEAU_CONVERSATION).toBe("ticket-intake")
    expect(env.ABOITEAU_TOOL_TOKEN).toBe(agentToolToken("control-secret"))
    expect(env.CONTROL_TOKEN).toBeUndefined()
  })

  test("only an active opted-in scoped conversation receives the consent tool", async () => {
    const { agentToolEnvironment } = await import("../src/agent-tool-config")
    const key = "tenant:test:agent:default:review"
    const config = { AGENT_TOOLS_ORIGIN: "https://aboiteau.example", AGENT_TOOLS_CONVERSATIONS: key }
    const runtime = (flag?: string, conversation = key) => buildOpencodeEnv(
      agentToolEnvironment({ ...config, VAULT_GITHUB_CONSENT: flag }, conversation, "control-secret"), "pw", readiness)
    expect(runtime().ABOITEAU_GITHUB_CONSENT).toBeUndefined()
    expect(runtime("paused").ABOITEAU_GITHUB_CONSENT).toBeUndefined()
    expect(runtime("true").ABOITEAU_GITHUB_CONSENT).toBeUndefined()
    expect(runtime("1", key + "-other").ABOITEAU_GITHUB_CONSENT).toBeUndefined()
    expect(runtime("1").ABOITEAU_GITHUB_CONSENT).toBe("1")
  })

  test("omits the tool identity when any part is missing", () => {
    const env = buildOpencodeEnv({ ABOITEAU_ORIGIN: "https://aboiteau.example" }, "pw", readiness)
    expect(env.ABOITEAU_ORIGIN).toBeUndefined()
    expect(env.ABOITEAU_TOOL_TOKEN).toBeUndefined()
  })

  test("always supplies the runtime paths even when the source omits them", () => {
    const env = buildOpencodeEnv({}, "pw", readiness)
    expect(env.HOME).toBeTruthy()
    expect(env.XDG_DATA_HOME).toBeTruthy()
    expect(env.XDG_CONFIG_HOME).toBeTruthy()
    expect(env.XDG_CACHE_HOME).toBeTruthy()
    expect(env.S3_ENDPOINT).toBe(readiness.endpoint)
  })

  test("only forwards the scoped report capability to OpenCode", () => {
    const env = buildOpencodeEnv({
      HARNESS_FEEDBACK_ORIGIN: "https://feedback.example.test", HARNESS_FEEDBACK_REPORT_TOKEN: "report-only",
      HARNESS_FEEDBACK_GITHUB_TOKEN: "issues-secret", HARNESS_FEEDBACK_WEBHOOK_SECRET: "signing-secret",
    }, "opencode-password", readiness)
    expect(env.HARNESS_FEEDBACK_ORIGIN).toBe("https://feedback.example.test")
    expect(env.HARNESS_FEEDBACK_REPORT_TOKEN).toBe("report-only")
    expect(env.HARNESS_FEEDBACK_GITHUB_TOKEN).toBeUndefined()
    expect(env.HARNESS_FEEDBACK_WEBHOOK_SECRET).toBeUndefined()
  })

  test("forwards the synthetic G1-C fixture flag only in its exact staging mode", () => {
    const enabled = buildOpencodeEnv({ G1_SYNTHETIC_PROVIDER: "g1c-v1" }, "pw", readiness)
    expect(enabled.G1_SYNTHETIC_PROVIDER).toBe("g1c-v1")
    const off = buildOpencodeEnv({ G1_SYNTHETIC_PROVIDER: "off" }, "pw", readiness)
    expect(off.G1_SYNTHETIC_PROVIDER).toBeUndefined()
    const unset = buildOpencodeEnv({}, "pw", readiness)
    expect(unset.G1_SYNTHETIC_PROVIDER).toBeUndefined()
  })

  test("omits stale browser attachment paths when disabled", () => {
    const env = buildOpencodeEnv({ CRAB_BROWSER_MCP: "/browser", CRAB_BROWSER_TOKEN_FILE: "/token" }, "pw", readiness)
    expect(Object.keys(env).filter(name => name.startsWith("CRAB_BROWSER_"))).toEqual([])
  })

  test("forwards only the browser attachment paths to OpenCode", () => {
    const env = buildOpencodeEnv({
      CRAB_BROWSER_ENABLED: "1",
      CRAB_BROWSER_MCP: "/usr/local/bin/crab-mcp",
      CRAB_BROWSER_SUPPORT_DIR: "/var/lib/aboiteau/browser",
      CRAB_BROWSER_TCP: "127.0.0.1:7777",
      CRAB_BROWSER_TOKEN_FILE: "/var/lib/aboiteau/run/crab.token",
      CRAB_BROWSER_TOKEN: "inline-secret",
    }, "opencode-password", readiness)
    expect(env.CRAB_BROWSER_MCP).toBe("/usr/local/bin/crab-mcp")
    expect(env.CRAB_BROWSER_SUPPORT_DIR).toBe("/var/lib/aboiteau/browser")
    expect(env.CRAB_BROWSER_TCP).toBe("127.0.0.1:7777")
    expect(env.CRAB_BROWSER_TOKEN_FILE).toBe("/var/lib/aboiteau/run/crab.token")
    expect(env.CRAB_BROWSER_TOKEN).toBeUndefined()
  })

  test("refuses to start OpenCode without validated native workspace readiness", () => {
    expect(() => buildOpencodeEnv({}, "pw", undefined)).toThrow("validated native workspace readiness is required")
  })

  test("keeps private clone credentials out of process arguments", () => {
    const token = "ghp_synthetic_clone_credential"
    const args = cloneArgs("https://github.com/owner/private", "main")
    expect(args).toEqual([
      "clone", "--depth", "1", "--branch", "main", "https://github.com/owner/private",
    ])
    expect(args.join(" ")).not.toContain(token)
    expect(args.join(" ")).not.toContain("extraheader")
    expect(args.join(" ")).not.toContain("AUTHORIZATION")

    const grant = "gpx_" + "a".repeat(64)
    const env = gitCloneEnvironment("https://github.com/owner/private", grant)
    expect(env.GIT_CONFIG_COUNT).toBe("2")
    expect(env.GIT_CONFIG_KEY_0).toBe("url.http://git.aboiteau/.insteadOf")
    const encoded = env.GIT_CONFIG_VALUE_1?.slice("AUTHORIZATION: basic ".length) ?? ""
    expect(Buffer.from(encoded, "base64").toString()).toBe(`x-access-token:${grant}`)
    expect(JSON.stringify(env)).not.toContain(token)
  })

  test("gives native Stow only its curated runtime environment", () => {
    const env = buildStowEnv({
      PATH: "/bin",
      HOME: "/state",
      CONTROL_TOKEN: "control-secret",
      OPENCODE_PASSWORD: "opencode-secret",
      OPERATOR_TOKEN: "provider-secret",
      HARNESS_FEEDBACK_ORIGIN: "https://feedback.example.test",
      HARNESS_FEEDBACK_REPORT_TOKEN: "report-only",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      LANG: "en_CA.UTF-8",
    })
    expect(env.PATH).toBe("/bin")
    expect(env.HOME).toBe("/state")
    expect(env.LANG).toBe("en_CA.UTF-8")
    expect(env.CONTROL_TOKEN).toBeUndefined()
    expect(env.OPENCODE_PASSWORD).toBeUndefined()
    expect(env.OPERATOR_TOKEN).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(Object.keys(env).sort()).toEqual([
      "HOME", "PATH", "WORKSPACE", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "LANG",
    ].sort())
  })
})
