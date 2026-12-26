import { describe, expect, it } from "vitest"
import {
  formatTenancyScan,
  scanTenancyBoundaries,
  stripComments,
  type TenancySource,
} from "../scripts/check-tenancy-boundaries"
import { conversationKey, type AgentRef, type TenancyDatabase } from "../src/tenancy"
import { channelOwnsConversation } from "../src/workspace-access-ingress"

/**
 * The guard's failing direction: every legacy fallback it is meant to catch
 * must produce a violation, and every sanctioned site must stay quiet.
 */

const source = (path: string, text: string): TenancySource => ({ path, text })

function rules(sources: TenancySource[]): string[] {
  return scanTenancyBoundaries(sources).violations
    .filter(violation => violation.rule !== "stale-allowlist")
    .map(violation => violation.rule)
}

/** Normalized pinned lines from the real allowlist, exercised as fixtures. */
const allowlisted = {
  globalAccess: source("src/vault.ts", 'export function legacySettings(env) {\n  return env.SETTINGS.getByName("global")\n}'),
  legacyCaller: source("src/index.ts", "const settings = legacySettings(env)"),
}

interface RawModules {
  [path: string]: () => Promise<string>
}

const rawModules = (import.meta as ImportMeta & {
  glob: (pattern: string, options: { query: string; import: string }) => RawModules
}).glob("../src/**/*.ts", { query: "?raw", import: "default" })

async function treeSources(): Promise<TenancySource[]> {
  return Promise.all(Object.entries(rawModules).map(async ([path, load]) =>
    source(path.replace("../", ""), await load())))
}

describe("tenancy boundary guard on the integrated tree", () => {
  it("restricts both the seed getter and its literal type to the tenancy export", () => {
    const declaration = 'export const LEGACY_ACCOUNT_STATE_KEY = backend.legacyAccountStateKey() as "account/state.tar.gz"'
    expect(rules([source("src/tenancy.ts", declaration)])).toEqual([])
    for (const text of [declaration, "return backend.legacyAccountStateKey()"]) {
      expect(rules([source("src/other.ts", text)])).toEqual(["account-state-literal"])
    }
    expect(rules([source("src/tenancy.ts", 'return "account/state.tar.gz"')])).toEqual(["account-state-literal"])
  })

  it("scans every source file and passes", async () => {
    const sources = await treeSources()
    expect(sources.length).toBeGreaterThan(100)
    expect(scanTenancyBoundaries(sources).violations).toEqual([])
  })

  it("fails a seeded violation added to the same tree", async () => {
    const sources = await treeSources()
    const seeded = [...sources, source("src/seeded-violation.ts", [
      "export function seed(env: { CHECKPOINTS: { get(key: string): unknown } }) {",
      '  return env.CHECKPOINTS.get("account/state.tar.gz")',
      "}",
    ].join("\n"))]
    expect(scanTenancyBoundaries(seeded).violations).toMatchObject([{
      rule: "account-state-literal", file: "src/seeded-violation.ts", line: 2,
    }])
  })
})

const AGENT_A: AgentRef = { tenantID: "tenant-a", agentID: "agent-a" }
const AGENT_B: AgentRef = { tenantID: "tenant-b", agentID: "agent-b" }
const KEY_A = conversationKey(AGENT_A, "CA:1")
const KEY_B = conversationKey(AGENT_B, "CB:1")

/** A D1 stand-in whose one channel resolves to the given agent. */
function channelBoundTo(agent: AgentRef): TenancyDatabase {
  return {
    prepare: () => ({
      bind: () => ({
        first: async <T>() => ({ agent_id: agent.agentID, tenant_id: agent.tenantID }) as T,
        run: async () => ({}),
        all: async <T>() => ({ results: [] as T[] }),
      }),
    }),
  }
}

describe("channel ownership ingress", () => {
  it("refuses legacy keys if the strict deployment loses its D1 binding", async () => {
    expect(await channelOwnsConversation({ TENANCY_MODE: "strict" }, "T1", "C1", "CA:1")).toBe(false)
  })

  it("denies A's conversation from B's channel, and a legacy key from any strict channel", async () => {
    const bChannel = { TENANCY: channelBoundTo(AGENT_B) }
    expect(await channelOwnsConversation(bChannel, "T1", "C1", KEY_A)).toBe(false)
    expect(await channelOwnsConversation(bChannel, "T1", "C1", "CA:1")).toBe(false)
    // Positive control: B's own conversation is reachable from B's channel.
    expect(await channelOwnsConversation(bChannel, "T1", "C1", KEY_B)).toBe(true)
    expect(await channelOwnsConversation({ TENANCY: channelBoundTo(AGENT_A) }, "T1", "C1", KEY_B)).toBe(false)
  })
})

describe("tenancy boundary guard", () => {
  it("passes a clean strict-path source", () => {
    const scan = scanTenancyBoundaries([source("src/clean.ts", [
      'import { conversationSettings } from "./vault"',
      "export function settings(env, key) { return conversationSettings(env, key) }",
    ].join("\n"))])
    expect(scan.violations).toEqual([])
    expect(scan.checkedFiles).toBe(1)
    expect(scan.allowlisted).toBe(0)
  })

  it("fails when a strict path addresses the global Settings DO directly", () => {
    const violations = scanTenancyBoundaries([
      source("src/rogue.ts", 'export const stub = env.SETTINGS.getByName("global")'),
    ]).violations
    expect(violations).toMatchObject([{
      rule: "global-settings", legacy: "legacySettings", file: "src/rogue.ts", line: 1,
    }])
  })

  it("passes only the pinned legacy accessor lines, never the file", () => {
    expect(rules([allowlisted.globalAccess, allowlisted.legacyCaller])).toEqual([])
    // The same call in another file is a violation even though its file is not.
    expect(rules([allowlisted.globalAccess, source("src/rogue.ts", "const settings = legacySettings(env)")]))
      .toEqual(["legacy-settings-accessor"])
    // A new call next to an allowed one is a violation: the allowance is the line.
    expect(rules([allowlisted.legacyCaller, source("src/index.ts", "const second = legacySettings(env)")]))
      .toEqual(["legacy-settings-accessor"])
    // One allowance covers one occurrence, not every identical line.
    expect(rules([source("src/index.ts", "const settings = legacySettings(env)\nconst settings = legacySettings(env)")]))
      .toEqual(["legacy-settings-accessor"])
  })

  it("fails the legacy seed and the unscoped Settings vault", () => {
    expect(rules([source("src/rogue.ts", "const key = accountStateKey(agent ?? DEFAULT_AGENT)")]))
      .toEqual(["account-state-key"])
    expect(rules([source("src/rogue.ts", "const scope = settingsVaultWorkspace(workspaceID(env))")]))
      .toEqual(["settings-vault-namespace", "workspace-id-scope"])
  })

  it("accepts the safe shapes without any allowance", () => {
    expect(rules([source("src/ok.ts", [
      "const key = accountStateKey(seedAgent(env, conversationKey))",
      "const scope = settingsVaultWorkspace(this.ctx.id.name)",
    ].join("\n"))])).toEqual([])
  })

  it("fails the undefined-hiding resolver outside tenancy.ts", () => {
    expect(rules([source("src/slack.ts", "const agent = await resolveAgentForChannel(env, team, channel)")]))
      .toEqual(["compat-resolver"])
  })

  it("fails a raw TENANCY_MODE branch outside tenancy.ts", () => {
    expect(rules([source("src/rogue.ts", 'if (env.TENANCY_MODE === "legacy") return fallback()')]))
      .toEqual(["direct-tenancy-mode"])
    expect(rules([source("src/rogue.ts", 'if (tenancyMode(env) === "legacy") return fallback()')]))
      .toEqual(["legacy-mode-branch"])
  })

  it("reports a stale allowance when its pinned line disappears", () => {
    const scan = scanTenancyBoundaries([allowlisted.globalAccess])
    expect(scan.violations).toContainEqual(expect.objectContaining({
      rule: "stale-allowlist", legacy: "legacySettings", file: "src/vault.ts",
      detail: expect.stringContaining("allowlisted fallback is gone"),
    }))
  })

  it("ignores legacy names in comments but not in code", () => {
    const text = [
      "// legacySettings(env) used to live here",
      "/* env.SETTINGS.getByName(\"global\") was the old path */",
      'const url = "https://example.test/settings"',
    ].join("\n")
    expect(stripComments(text)).not.toContain("legacySettings(env) used")
    expect(rules([source("src/doc.ts", text)])).toEqual([])
  })

  it("formats the scan for an operator", () => {
    const text = formatTenancyScan(scanTenancyBoundaries([source("src/rogue.ts", 'env.SETTINGS.getByName("global")')]))
    expect(text).toContain("tenancy boundaries: 1 file(s)")
    expect(text).toContain("src/rogue.ts:1 [global-settings]")
  })
})
