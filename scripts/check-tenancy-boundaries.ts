/**
 * Tenancy boundary ratchet: a strict path must not regain a legacy fallback.
 *
 * R1-5 scopes a conversation's settings, vault and account seed to its agent.
 * One convenient fallback (`getByName("global")`, the legacy seed key, the
 * undefined-hiding resolver) can silently undo that, and it looks like
 * resilience in review. This guard scans `src/` for the known escapes and
 * fails on every occurrence that is not pinned, line by line, to an explicit
 * allowance.
 *
 * Allowances are keyed by legacy function, never by file: a new call in an
 * already-allowed file still fails unless its exact line is recorded here with
 * a reason, and an allowed line that disappears also fails so the list cannot
 * rot. There is deliberately no --update mode; changing this boundary is a
 * reviewed edit to the allowance table.
 *
 * Usage: bun scripts/check-tenancy-boundaries.ts [root]
 */

export interface TenancySource {
  path: string
  text: string
}

export interface TenancyViolation {
  rule: string
  legacy: string
  file: string
  line: number
  detail: string
  summary: string
}

export interface TenancyScan {
  violations: TenancyViolation[]
  checkedFiles: number
  allowlisted: number
}

interface LegacySite {
  file: string
  /** Whitespace-normalized source line the fallback is pinned to. */
  line: string
  reason: string
}

interface LegacyAllowance {
  /** The legacy function or capability, the unit of the allowance. */
  legacy: string
  description: string
  sites: LegacySite[]
}

interface BoundaryRule {
  id: string
  legacy: string
  pattern: RegExp
  /** When set, the match must continue with this expression or it is a violation. */
  requires?: RegExp
  requirement?: string
  summary: string
}

/** Strict-path escapes, each named after the legacy capability it re-opens. */
const BOUNDARY_RULES: BoundaryRule[] = [
  {
    id: "global-settings",
    legacy: "legacySettings",
    pattern: /SETTINGS\.getByName\(\s*["']global["']\s*\)/g,
    summary: "A strict conversation must never address the global Settings DO directly.",
  },
  {
    id: "legacy-settings-accessor",
    legacy: "legacySettings",
    pattern: /(?<!function )legacySettings\(/g,
    summary: "legacySettings() may only remain on explicitly allowlisted pre-tenant surfaces.",
  },
  {
    id: "compat-resolver",
    legacy: "resolveAgentForChannel",
    pattern: /(?<!function )resolveAgentForChannel\(/g,
    summary: "Ingress must handle explicit resolution states, not the undefined-hiding projection.",
  },
  {
    id: "legacy-mode-branch",
    legacy: "legacyModeBranch",
    pattern: /tenancyMode\([^)]*\)\s*===?\s*["']legacy["']/g,
    summary: "Only the explicit TENANCY_MODE=legacy migration branches may fall back.",
  },
  {
    id: "direct-tenancy-mode",
    legacy: "tenancyMode",
    pattern: /TENANCY_MODE\s*===?/g,
    summary: "Read the mode through tenancyMode(), never the raw setting.",
  },
  {
    id: "workspace-id-scope",
    legacy: "workspaceID",
    pattern: /(?<!function )workspaceID\(/g,
    summary: "Vault and Settings scopes derive from the DO name, not WORKSPACE_ID.",
  },
  {
    id: "account-state-key",
    legacy: "accountStateKey",
    pattern: /(?<!function )accountStateKey\(/g,
    requires: /^accountStateKey\(\s*seedAgent\(/,
    requirement: "accountStateKey(seedAgent(...))",
    summary: "The account seed key must come from seedAgent(), never a bare legacy key.",
  },
  {
    id: "settings-vault-namespace",
    legacy: "settingsVaultWorkspace",
    pattern: /(?<!function )settingsVaultWorkspace\(/g,
    requires: /^settingsVaultWorkspace\(\s*this\.ctx\.id\.name\s*\)/,
    requirement: "settingsVaultWorkspace(this.ctx.id.name)",
    summary: "A Settings DO scopes its vault by its own identity, never another DO or WORKSPACE_ID.",
  },
  {
    id: "account-state-literal",
    legacy: "legacyAccountSeed",
    pattern: /account\/state\.tar\.gz/g,
    summary: "The legacy account seed path lives in tenancy.ts only.",
  },
]

/** Sanctioned legacy sites. Every entry names why the fallback is still correct. */
const LEGACY_ALLOWANCES: LegacyAllowance[] = [
  {
    legacy: "legacySettings",
    description: "Pre-tenant surfaces that legitimately address the global Settings DO.",
    sites: [
      { file: "src/vault.ts", line: 'return env.SETTINGS.getByName("global")',
        reason: "legacySettings is the one accessor for the pre-tenant Settings DO" },
      { file: "src/worker-routes.ts", line: 'return env.SETTINGS.getByName("global").fetch(`https://settings${path}`, {',
        reason: "settingsDo owns the global conversation registry and alerts" },
      { file: "src/vault.ts", line: "return name === LEGACY_SETTINGS_NAME ? legacySettings(env) : env.SETTINGS.getByName(name)",
        reason: "only reached for names a strict conversation cannot resolve" },
      { file: "src/index.ts", line: "const settings = legacySettings(env)",
        reason: "operator settings API on the pre-tenant global DO" },
      { file: "src/index.ts", line: 'const response = await legacySettings(env).fetch("https://settings/get")',
        reason: "health check reports the global DO" },
      { file: "src/onboarding-github-token.ts", line: "const settings = legacySettings(env)",
        reason: "pre-tenant onboarding has no agent to scope the vault to yet" },
      { file: "src/workspace-check-collector.ts", line: "const url = new URL(request.url), settings = legacySettings(env)",
        reason: "the check collector is a pre-tenant service" },
      { file: "src/conversation/workspace-check-registration.ts", line: 'const result = await legacySettings(env).fetch("https://settings/conversations", {',
        reason: "registers the conversation in the global registry" },
    ],
  },
  {
    legacy: "workspaceID",
    description: "Deployment-scoped keys that are not a conversation's Settings or vault namespace.",
    sites: [
      { file: "src/conversation.ts", line: '...(embedded ? { prepareWorkspaceRepository: repositoryImportPreparation({ importer: env.WORKSPACE_IMPORTER, peerToken: env.WORKSPACE_IMPORTER_PEER_TOKEN, store: this.store, tenantID: workspaceID(env), conversationID: ctx.id.toString() }) } : {}),',
        reason: "workspace import scope is still deployment-wide, not a Settings route" },
      { file: "src/conversation.ts", line: "workspaceID: workspaceID(env),",
        reason: "checkpoint archive keys are still deployment-scoped" },
      { file: "src/index.ts", line: "const key = master ? await deriveWorkspaceKey(master, workspaceID(env)) : undefined",
        reason: "onboarding archive encryption is deployment-scoped" },
      { file: "src/index.ts", line: '...(master ? { customMetadata: { encrypted: "1", keyId: await archiveKeyId(master, workspaceID(env)) } } : {}),',
        reason: "onboarding archive key id is deployment-scoped" },
      { file: "src/workspace-credential-vault.ts", line: 'namespace: agent ? `${agent.tenantID}:${agent.agentID}` : `legacy/${workspaceID(env)}`,',
        reason: "legacy credential namespace for un-namespaced conversations" },
      { file: "src/conversation/workspace-access.ts", line: 'return `workspace-access/${agent ? agentVaultWorkspace(agent) : workspaceID(this.options.env)}`',
        reason: "legacy vault namespace for un-namespaced conversations" },
    ],
  },
  {
    legacy: "legacyModeBranch",
    description: "The explicit TENANCY_MODE=legacy migration branches, never an error fallback.",
    sites: [
      { file: "src/slack-intake.ts", line: 'return tenancyMode(env) === "legacy" && !namespaced ? "allowed" : "denied"',
        reason: "dispatch re-check keeps the documented backfill window" },
      { file: "src/slack-ingress.ts", line: 'if (tenancyMode(env) === "legacy") {',
        reason: "unbound channels stay on legacy keys only in the explicit backfill window" },
      { file: "src/workspace-access-ingress.ts", line: 'return tenancyMode(env) === "legacy" && !owner',
        reason: "workspace links keep the pre-tenancy projection only in the explicit window" },
      { file: "src/vault.ts", line: 'if (key === PRE_TENANT_CONVERSATION || tenancyMode(env) === "legacy") return LEGACY_SETTINGS_NAME',
        reason: "the explicit backfill window keeps un-namespaced conversations on the global DO" },
    ],
  },
  {
    legacy: "tenancyMode",
    description: "The single read of TENANCY_MODE.",
    sites: [
      { file: "src/tenancy.ts", line: 'return env.TENANCY_MODE === "legacy" ? "legacy" : "strict"',
        reason: "tenancyMode() is the one place the raw setting is interpreted" },
    ],
  },
  {
    legacy: "legacyAccountSeed",
    description: "The legacy account seed path is defined once, in tenancy.ts.",
    sites: [
      { file: "src/tenancy.ts", line: 'export const LEGACY_ACCOUNT_STATE_KEY = "account/state.tar.gz"',
        reason: "the legacy key constant itself" },
      { file: "src/tenancy.ts", line: '? `tenants/${agent.tenantID}/agents/${agent.agentID}/account/state.tar.gz`',
        reason: "the agent-scoped key shares the archive suffix" },
    ],
  },
]

function allowanceFor(legacy: string): LegacyAllowance | undefined {
  return LEGACY_ALLOWANCES.find(entry => entry.legacy === legacy)
}

/** Collapse formatting so an allowance pins code, not indentation. */
function normalize(line: string): string {
  return line.trim().replace(/\s+/g, " ")
}

/**
 * Copy one quoted run unchanged; escapes are honored so a quote inside a
 * string does not end it early.
 */
function copyQuoted(text: string, start: number, quote: string): { text: string; end: number } {
  let copied = quote
  let index = start + 1
  while (index < text.length) {
    const char = text[index] ?? ""
    copied += char
    index++
    if (char === "\\") { copied += text[index] ?? ""; index++; continue }
    if (char === quote) break
  }
  return { text: copied, end: index }
}

function copyLineComment(text: string, start: number): { text: string; end: number } {
  let index = start
  while (index < text.length && text[index] !== "\n") index++
  return { text: " ".repeat(index - start), end: index }
}

function copyBlockComment(text: string, start: number): { text: string; end: number } {
  let copied = ""
  let index = start
  while (index < text.length) {
    const char = text[index] ?? ""
    if (char === "*" && text[index + 1] === "/") return { text: copied + "  ", end: index + 2 }
    copied += char === "\n" ? "\n" : " "
    index++
  }
  return { text: copied, end: index }
}

/**
 * Blank out comments while keeping string contents (URLs, template literals)
 * intact: a legacy name mentioned in prose is not a fallback.
 */
export function stripComments(text: string): string {
  let out = ""
  let index = 0
  while (index < text.length) {
    const char = text[index] ?? ""
    const next = text[index + 1]
    if (char === "/" && next === "/") {
      const comment = copyLineComment(text, index + 2)
      out += "  " + comment.text
      index = comment.end
      continue
    }
    if (char === "/" && next === "*") {
      const comment = copyBlockComment(text, index + 2)
      out += "  " + comment.text
      index = comment.end
      continue
    }
    if (char === '"' || char === "'" || char === "`") {
      const quoted = copyQuoted(text, index, char)
      out += quoted.text
      index = quoted.end
      continue
    }
    out += char
    index++
  }
  return out
}

interface LineMatch {
  rule: BoundaryRule
  line: string
  lineNumber: number
  index: number
}

function lineMatches(rule: BoundaryRule, line: string, lineNumber: number): LineMatch[] {
  const matches: LineMatch[] = []
  rule.pattern.lastIndex = 0
  for (let match = rule.pattern.exec(line); match; match = rule.pattern.exec(line)) {
    matches.push({ rule, line, lineNumber, index: match.index })
  }
  return matches
}

function violation(match: LineMatch, file: string, detail: string): TenancyViolation {
  return {
    rule: match.rule.id, legacy: match.rule.legacy, file, line: match.lineNumber,
    detail, summary: match.rule.summary,
  }
}

function checkMatch(match: LineMatch, file: string, used: Set<LegacySite>): TenancyViolation | undefined {
  // A shape rule proves the safe form itself: accountStateKey(seedAgent(...))
  // needs no line allowance, while a bare legacy call is always a violation.
  if (match.rule.requires) {
    if (match.rule.requires.test(match.line.slice(match.index))) return undefined
    return violation(match, file, `expected ${match.rule.requirement ?? "the required expression"}, found: ${match.line.slice(match.index, match.index + 90)}`)
  }
  // One allowance covers one occurrence: a duplicated fallback line needs a
  // second, reviewed entry instead of riding on the first.
  const site = allowanceFor(match.rule.legacy)?.sites.find(entry =>
    !used.has(entry) && entry.file === file && entry.line === match.line)
  if (!site) return violation(match, file, "no explicit allowance names this legacy fallback")
  used.add(site)
  return undefined
}

function staleAllowances(used: Set<LegacySite>, scanned: Set<string>): TenancyViolation[] {
  const stale: TenancyViolation[] = []
  for (const allowance of LEGACY_ALLOWANCES) {
    for (const site of allowance.sites) {
      if (!scanned.has(site.file) || used.has(site)) continue
      stale.push({
        rule: "stale-allowlist", legacy: allowance.legacy, file: site.file, line: 0,
        detail: `allowlisted fallback is gone: ${site.line}`,
        summary: "Remove the stale allowance or restore the pinned line.",
      })
    }
  }
  return stale
}

/** Scan sources for legacy fallbacks that escaped their explicit allowance. */
export function scanTenancyBoundaries(sources: TenancySource[]): TenancyScan {
  const ordered = [...sources].sort((left, right) => left.path.localeCompare(right.path))
  const scanned = new Set(ordered.map(source => source.path))
  const used = new Set<LegacySite>()
  const violations: TenancyViolation[] = []
  for (const source of ordered) {
    const lines = stripComments(source.text).split("\n")
    lines.forEach((raw, index) => {
      const line = normalize(raw)
      if (!line) return
      for (const rule of BOUNDARY_RULES) {
        for (const match of lineMatches(rule, line, index + 1)) {
          const found = checkMatch(match, source.path, used)
          if (found) violations.push(found)
        }
      }
    })
  }
  violations.push(...staleAllowances(used, scanned))
  violations.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line || left.rule.localeCompare(right.rule))
  return { violations, checkedFiles: ordered.length, allowlisted: used.size }
}

/** Human-readable report; zero violations still summarizes what was checked. */
export function formatTenancyScan(scan: TenancyScan): string {
  const header = `tenancy boundaries: ${scan.checkedFiles} file(s), ${scan.allowlisted} allowlisted legacy site(s), ${scan.violations.length} violation(s)`
  const rows = scan.violations.map(entry => entry.rule === "stale-allowlist"
    ? `${entry.file}: ${entry.detail} [${entry.legacy}]`
    : `${entry.file}:${entry.line} [${entry.rule}] ${entry.detail}\n  ${entry.summary}`)
  return [header, ...rows].join("\n")
}

interface BunShell {
  Glob: new (pattern: string) => { scan(options: { cwd: string }): AsyncIterable<string> }
  file(path: string): { text(): Promise<string> }
}

declare const Bun: BunShell

async function readTree(root: string): Promise<TenancySource[]> {
  const sources: TenancySource[] = []
  for await (const path of new Bun.Glob("src/**/*.ts").scan({ cwd: root })) {
    sources.push({ path, text: await Bun.file(`${root}/${path}`).text() })
  }
  return sources
}

async function main(): Promise<void> {
  const root = process.argv[2] ?? "."
  const scan = scanTenancyBoundaries(await readTree(root))
  console.log(formatTenancyScan(scan))
  if (scan.violations.length) process.exitCode = 1
}

const entry = import.meta as ImportMeta & { main?: boolean }
if (entry.main) await main()
