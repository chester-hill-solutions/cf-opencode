import { HARNESS_FEEDBACK_REPORT_PATH } from "./harness-feedback-contract"

/** Bound worker configuration for the reporting tool; null when inspection cannot evaluate it. */
export interface WorkspacePreflightFeedback {
  reporting: "available" | "unavailable"
  reason: "enabled" | "not_opted_in" | "configuration_incomplete"
  supervisor: {
    path: typeof HARNESS_FEEDBACK_REPORT_PATH
    receipts: { created: "issue.url"; unconfirmed: "reference" }
  } | null
  optIn: {
    variable: "HARNESS_FEEDBACK_REPORTERS"
    conversationKey: string
    missing: string[]
  } | null
}

export interface WorkspacePreflight {
  schemaVersion: 1
  mode: "read_only"
  status: "blocked" | "needs_verification"
  repository: { kind: "git" | "none" | "unavailable"; head: string | null; branch: string | null; dirty: boolean | null }
  tools: Array<{ name: string; available: boolean }>
  project: { packageManager: "bun" | "npm" | "pnpm" | "yarn" | null; manifests: string[]; scripts: string[]; guidance: string[]; dependencies: "present" | "missing" | "unknown" }
  suggestions: Array<{ purpose: "setup" | "check"; argv: string[]; requiresApproval: true }>
  findings: Array<{ code: string; severity: "blocker" | "warning" | "info"; message: string }>
  verification: { setup: "not_run"; checks: "not_run" }
  feedback: WorkspacePreflightFeedback | null
}

const scriptName = /^[A-Za-z][A-Za-z0-9:_-]{0,63}$/
const feedbackVariable = /^HARNESS_FEEDBACK_[A-Z_]+$/
const FEEDBACK_OPT_IN = "HARNESS_FEEDBACK_REPORTERS" as const
const FEEDBACK_RECEIPTS = { created: "issue.url", unconfirmed: "reference" } as const

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid workspace preflight")
  return input as Record<string, unknown>
}

function text(input: unknown, max = 240): string {
  if (typeof input !== "string" || !input || input.length > max || /[\x00-\x1f\x7f]/.test(input)) {
    throw new Error("invalid workspace preflight string")
  }
  return input
}

function choice<T extends string>(input: unknown, choices: readonly T[]): T {
  if (!choices.includes(input as T)) throw new Error("invalid workspace preflight choice")
  return input as T
}

function list(input: unknown, max = 64): unknown[] {
  if (!Array.isArray(input) || input.length > max) throw new Error("invalid workspace preflight list")
  return input
}

function names(input: unknown, pattern: RegExp): string[] {
  return list(input).map(item => {
    const name = text(item, 80)
    if (!pattern.test(name)) throw new Error("invalid workspace preflight name")
    return name
  })
}

function feedbackSupervisor(value: unknown): WorkspacePreflightFeedback["supervisor"] {
  if (value === null || value === undefined) return null
  const entry = record(value), receipts = record(entry.receipts)
  if (entry.path !== HARNESS_FEEDBACK_REPORT_PATH ||
    receipts.created !== FEEDBACK_RECEIPTS.created || receipts.unconfirmed !== FEEDBACK_RECEIPTS.unconfirmed) {
    throw new Error("invalid workspace feedback fallback")
  }
  return { path: HARNESS_FEEDBACK_REPORT_PATH, receipts: { ...FEEDBACK_RECEIPTS } }
}

function feedbackOptIn(value: unknown): WorkspacePreflightFeedback["optIn"] {
  if (value === null || value === undefined) return null
  const entry = record(value)
  if (entry.variable !== FEEDBACK_OPT_IN) throw new Error("invalid workspace feedback opt-in")
  const conversationKey = text(entry.conversationKey, 256)
  const missing = list(entry.missing, 8).map(item => {
    const name = text(item, 80)
    if (!feedbackVariable.test(name)) throw new Error("invalid workspace feedback opt-in variable")
    return name
  })
  return { variable: FEEDBACK_OPT_IN, conversationKey, missing }
}

function feedback(value: unknown): WorkspacePreflightFeedback | null {
  if (value === null || value === undefined) return null
  const entry = record(value)
  const reporting = choice(entry.reporting, ["available", "unavailable"] as const)
  const reason = choice(entry.reason, ["enabled", "not_opted_in", "configuration_incomplete"] as const)
  if ((reporting === "available") !== (reason === "enabled")) throw new Error("inconsistent workspace feedback")
  const supervisor = feedbackSupervisor(entry.supervisor)
  const optIn = feedbackOptIn(entry.optIn)
  if (reporting === "available" && (supervisor || optIn)) throw new Error("inconsistent workspace feedback fallback")
  if (reporting === "unavailable" && !supervisor && !optIn) throw new Error("missing workspace feedback fallback")
  return { reporting, reason, supervisor, optIn }
}

function checkSuggestion(argv: string[], scripts: string[]): void {
  const script = argv[2]
  if (argv.length !== 3 || argv[1] !== "run" || !script || !scriptName.test(script) || !scripts.includes(script)) {
    throw new Error("unsafe workspace suggestion")
  }
}

function suggestion(
  item: unknown,
  packageManager: WorkspacePreflight["project"]["packageManager"],
  scripts: string[],
): WorkspacePreflight["suggestions"][number] {
  const entry = record(item), purpose = choice(entry.purpose, ["setup", "check"] as const)
  const argv = list(entry.argv, 6).map(arg => text(arg, 80))
  if (entry.requiresApproval !== true || !packageManager || argv[0] !== packageManager) throw new Error("unsafe workspace suggestion")
  const setup = new Set(["bun install --frozen-lockfile", "npm ci", "pnpm install --frozen-lockfile", "yarn install --immutable", "yarn install --frozen-lockfile"])
  if (purpose === "setup" && !setup.has(argv.join(" "))) throw new Error("unsafe workspace suggestion")
  if (purpose === "check") checkSuggestion(argv, scripts)
  return { purpose, argv, requiresApproval: true }
}

export function parseWorkspacePreflight(value: unknown): WorkspacePreflight {
  const body = record(value), repo = record(body.repository), project = record(body.project), verification = record(body.verification)
  if (body.schemaVersion !== 1 || body.mode !== "read_only" || verification.setup !== "not_run" || verification.checks !== "not_run") throw new Error("workspace preflight must remain unverified and read only")
  const head = repo.head === null ? null : text(repo.head, 64)
  const branch = repo.branch === null ? null : text(repo.branch, 200)
  if ((head !== null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) || (branch !== null && !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch)) || (repo.dirty !== null && typeof repo.dirty !== "boolean")) throw new Error("invalid workspace repository metadata")
  const scripts = names(project.scripts, scriptName)
  const packageManager = project.packageManager === null ? null : choice(project.packageManager, ["bun", "npm", "pnpm", "yarn"] as const)
  const findings = list(body.findings).map(item => {
    const entry = record(item), code = text(entry.code, 64)
    if (!/^[a-z][a-z0-9_]*$/.test(code)) throw new Error("invalid preflight code")
    return { code, severity: choice(entry.severity, ["blocker", "warning", "info"] as const), message: text(entry.message) }
  })
  const status = choice(body.status, ["blocked", "needs_verification"] as const)
  if ((status === "blocked") !== findings.some(item => item.severity === "blocker")) throw new Error("inconsistent workspace preflight status")
  return {
    schemaVersion: 1, mode: "read_only", status,
    repository: { kind: choice(repo.kind, ["git", "none", "unavailable"] as const), head, branch, dirty: repo.dirty },
    tools: list(body.tools, 16).map(item => {
      const tool = record(item), name = text(tool.name, 32)
      if (!/^[a-z][a-z0-9-]*$/.test(name) || typeof tool.available !== "boolean") throw new Error("invalid workspace tool")
      return { name, available: tool.available }
    }),
    project: { packageManager, scripts, manifests: names(project.manifests, /^[A-Za-z][A-Za-z0-9._-]*$/), guidance: names(project.guidance, /^[A-Za-z][A-Za-z0-9._-]*$/), dependencies: choice(project.dependencies, ["present", "missing", "unknown"] as const) },
    suggestions: list(body.suggestions, 16).map(item => suggestion(item, packageManager, scripts)),
    findings, verification: { setup: "not_run", checks: "not_run" },
    feedback: feedback(body.feedback),
  }
}
