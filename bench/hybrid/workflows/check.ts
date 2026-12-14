import ts from "typescript"
import { flows, owners, proofs, type Evidence, type Flow, type Proof } from "./catalog"
import { discover, read, type Read, type Entry } from "./discover"

// Independent obligations. Deleting a binding and its proof together must fail.
const required = {
  caption: ["attachments", "current", 'expect(retried.calls.filter((call) => call.path.endsWith("/prompt"))).toHaveLength(0)'],
  unsupported: ["attachments", "denial", "expect(result.state?.budgetReservation).toBeUndefined()"],
  replay: ["replay", "current", "expect(runtimeBorrows).toBe(0)"],
  steering: ["steer", "current", 'expect(await storage.list()).toEqual(before)'],
  stop: ["cancel", "current", 'expect(repeated).toMatchObject({ ok: false, status: 409, error: "interrupt_pending" })'],
  submit: ["submit", "current", "expect(status.turn.id).toBe(submitted.turn.id)"],
  restart: ["resume", "current", "assert.equal(fixture.prompts.length, 1)"],
  automation: ["trigger", "current", 'await expect(f.wake(expectedRuleID, 1)).rejects.toThrow("synthetic wake failure")'],
  review: ["review", "current", "expect(secondEvidence).not.toContain(firstSnapshot.commit)"],
  publish: ["publish", "current", "expect(f.actions).toEqual(actions)"],
  jobs: ["jobs", "current", 'expect(conversationJobKindForFunction("removedLegacyHandler")).toBeUndefined()'],
  edit: ["files", "candidate", "expect(editCalls).toBe(1)"],
  accounts: ["reconcile", "candidate", "expect(continued).toBe(false)"],
  wake: ["jobs", "candidate", "expect(await jobs.acknowledge(first.kind, first.token)).toBe(false)"],
  native: ["native", "candidate", 'expect((await post(startPath, "developer", { revisionID: "11111111-1111-4111-8111-111111111111", call })).status).toBe(401)'],
} as const satisfies Record<Evidence, [string, "current" | "denial" | "candidate", string]>

function contains(node: ts.Node, expression: string): boolean {
  return (ts.isExpressionStatement(node) && node.expression.getText() === expression)
    || Boolean(ts.forEachChild(node, child => contains(child, expression) || undefined))
}

function hasCheck(source: ts.SourceFile, proof: Proof, assertion: string) {
  if (proof.file.startsWith("scripts/")) return contains(source, proof.test) && contains(source, assertion)
  function matches(node: ts.Node): boolean {
    if (ts.isCallExpression(node) && ["it", "test"].includes(node.expression.getText())) {
      const [name, body] = node.arguments
      return Boolean(name && ts.isStringLiteral(name) && name.text === proof.test && body && contains(body, assertion))
    }
    return Boolean(ts.forEachChild(node, child => matches(child) || undefined))
  }
  return matches(source)
}

function witnesses(rows: Flow[], load: Read, checks: Partial<Record<Evidence, Proof>>) {
  return Object.entries(required).map(([key, [id, host, assertion]]) => {
    const proof = checks[key as Evidence]
    if (!proof?.scope.trim() || rows.find(row => row.id === id)?.[host] !== key) throw new Error("Missing proof " + key)
    const ast = ts.createSourceFile(proof.file, load(proof.file), ts.ScriptTarget.Latest, true)
    if (!hasCheck(ast, proof, assertion)) throw new Error("Stale proof " + key)
    const runner = proof.file.startsWith("scripts/") ? "bun --no-env-file" : proof.file.startsWith("tests/") ? "bun test" : "bun run test:workers"
    return { key, ...proof, assertion, command: runner + " " + proof.file }
  })
}

const planned = new Map([["delegate", 134], ["handover", 194], ["media", 470], ["lookup", 442]])
const fields = ["id", "outcome", "mode", "inputs", "approval", "effects", "budget", "timeout", "retry", "failure",
  "negative", "director", "authorizer", "executor", "reviewer", "parent", "record"] as const

function validate(row: Flow) {
  if (!Object.values(owners).some(([owner]) => owner === row.owner)) throw new Error("Ambiguous owner " + row.id)
  for (const field of fields) if (!row[field]?.trim()) throw new Error("Missing " + field + " for " + row.id)
  if ("optional" in row || "required" in row) throw new Error("Cannot override required path " + row.id)
  if (row.gaps.some(issue => !Number.isSafeInteger(issue) || issue < 1)) throw new Error("Invalid gap " + row.id)
  checkBindings(row)
}

function checkBindings(row: Flow) {
  for (const host of ["current", "candidate", "denial"] as const) {
    const proof = row[host]
    if (proof && (required[proof]?.[0] !== row.id || required[proof][1] !== host)) throw new Error("Misassigned proof " + row.id)
  }
}

function reconcile(rows: Flow[], entries: Entry[]) {
  const ids = new Set<string>()
  const assignments = new Map<string, string>()
  for (const row of rows) {
    validate(row)
    if (ids.has(row.id)) throw new Error("Duplicate workflow " + row.id)
    ids.add(row.id)
    if (!row.entries.length && !planned.has(row.id)) throw new Error("Empty workflow " + row.id)
    for (const entry of row.entries) {
      if (assignments.has(entry)) throw new Error("Ambiguous owner " + entry)
      assignments.set(entry, row.id)
    }
  }
  checkPlans(rows)
  return bind(entries, assignments)
}

function checkPlans(rows: Flow[]) {
  for (const [id, issue] of planned) {
    const row = rows.find(item => item.id === id)
    if (!row?.gaps.includes(issue) || row.entries.length) throw new Error("Missing proposed path " + id)
  }
}

function bind(entries: Entry[], assignments: Map<string, string>) {
  const result = entries.map(entry => {
    const workflow = assignments.get(entry.id)
    if (!workflow) throw new Error("Unmapped or duplicate " + entry.id + " in " + entry.file)
    assignments.delete(entry.id)
    // Evaluate only the repository default. No deployment is queried.
    const status = workflow === "branch" ? "disabled" : "current"
    return { ...entry, workflow, status }
  })
  if (assignments.size) throw new Error("Stale registration " + assignments.keys().next().value)
  return result
}

const delegated = new Map([
  ["GET:/api/agent/models", "boundary:/api/agent/"],
  ["PUT:/api/agent/preferences", "boundary:/api/agent/"],
  ["PUT:/api/conversations/:key/workspace/automation/github/review", "forward:/api/conversations/:key/workspace/automation"],
])

function documented(entries: Entry[], load: Read) {
  const known = new Set(entries.map(entry => entry.id))
  const routes = new Map<string, string>()
  for (const match of load("README.md").matchAll(/\b(GET|HEAD|DELETE|PATCH|PUT|POST)\s+(\/api\/[\w:/-]+)/g)) {
    const id = match[1] + ":" + match[2]
    const target = id.replace(":/api/conversations/:key/", ":")
    const registration = known.has(id) ? id : delegated.get(id) ?? "browser:" + target
    if (!known.has(registration)) throw new Error("Undocumented mapping for " + id)
    routes.set(id, registration)
  }
  const runbook = load("docs/runbook.md")
  const source = load("src/workspace-features.ts")
  for (const name of ["WORKSPACE_PINNED_STARTS", "WORKSPACE_FEATURE_FLAGS"]) {
    if (!runbook.includes(name) || !source.includes("env." + name)) throw new Error("Stale flag " + name)
  }
  if (!source.includes('pinnedStarts: env.WORKSPACE_PINNED_STARTS === "true"')) throw new Error("Review pinned starts default")
  if (!load("src/branch-mcp.ts").includes('env.WORKSPACE_PINNED_STARTS !== "true"')) throw new Error("Review branch MCP default")
  return Object.fromEntries(routes)
}

function disposition(id: string) {
  if (planned.has(id)) return "proposed"
  return id === "branch" ? "disabled" : "current"
}

export function inventory(rows = flows, load: Read = read, checks: Partial<Record<Evidence, Proof>> = proofs) {
  const entries = discover(load)
  const registrations = reconcile(rows, entries)
  const documentation = documented(entries, load)
  const evidence = witnesses(rows, load, checks)
  const workflows = rows.map(row => ({
    ...row, required: true, status: disposition(row.id),
    profiles: {
      current: { evidence: row.current ? "partial synthetic" : "missing", blockers: [482, ...row.gaps] },
      standalone: { evidence: row.candidate ? "partial synthetic" : "missing", blockers: [482, 456, ...row.gaps] },
    },
  }))
  return { registrations, documentation, evidence, workflows }
}

export function qualify(report: ReturnType<typeof inventory>) {
  const blocked = { current: 0, standalone: 0 }
  let first = ""
  for (const row of report.workflows) {
    for (const profile of ["current", "standalone"] as const) {
      const status = row.profiles[profile]
      if (!status.blockers.length && status.evidence === "verified") continue
      blocked[profile]++
      first ||= row.outcome + " (" + status.evidence + " evidence, " + status.blockers.map(id => "#" + id).join(", ") + ")"
    }
  }
  if (first) throw new Error("Unqualified workflows, current " + blocked.current + ", standalone " + blocked.standalone +
    ". First gap: " + first + ". Use --json for owners, evidence and blockers.")
}

function main(args: string[]) {
  if (args.some(arg => !["--json", "--qualify"].includes(arg))) throw new Error("Use --json or --qualify")
  const report = inventory()
  console.log(args.includes("--json") ? JSON.stringify(report, null, 2) :
    report.registrations.length + " source entries, " + report.workflows.length + " workflows, " + report.evidence.length +
    " check references. No tests executed. Current and standalone profiles blocked. Use --json for details.")
  if (args.includes("--qualify")) qualify(report)
}

if (import.meta.main) {
  try {
    main(Bun.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Workflow check failed")
    process.exitCode = 1
  }
}
