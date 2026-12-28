import { evidenceMatrix } from "./matrix"
import ts from "typescript"
import { conversationCapability } from "../../../src/api-key-scope"
import { API_KEY_CAPABILITIES } from "../../../src/api-keys"
import { workspacePermissions } from "../../../src/workspace-permissions"
import { routingSignatures } from "./delegated"
import baseline from "./baseline.json"
import { flows, owners, proofs, type Evidence, type Flow, type Proof } from "./catalog"
import { discover, read, type Read, type Entry } from "./discover"

// Independent obligations. Deleting a binding and its proof together must fail.
const required = {
  preferences: ["keyPreferences", "current", 'expect(await denied.json()).toMatchObject({ code: "insufficient_capability", capability: "settings:write" })', 'expect(written.status).toBe(200)'],
  retired: ["agentPublish", "denial", "expect(effects).toBe(0)"],
  memory: ["memory", "current", 'expect(store.users.U1?.map((entry) => entry.text)).toEqual(["I prefer terse replies"])'],
  memoryAudience: ["memory", "denial", 'expect(await command("!memory", "peer", "U2")).not.toContain("purple ink")', 'expect(await memory.context("U1")).toEqual(original)'],
  recent: ["lookup", "current", "expect(await ledger()).toEqual(paid)", 'await list(fresh, view, expected)'],
  isolation: ["lookup", "denial", "await peerIsolation(environment(), await login(), await login(), await login())"],
  authority: ["steer", "denial", 'expect(() => inspectRetained({ submission, control: { ...control, director: "invented" } }, selected)).toThrow("invalid")'],
  cleanup: ["delete", "denial", "expect(result.deleteStatus).toBe(409)"],
  browserReplay: ["replay", "denial", "assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 1 })"],
  caption: ["attachments", "current", 'expect(retried.calls.filter((call) => call.path.endsWith("/prompt"))).toHaveLength(0)', 'expect(prompt?.files).toHaveLength(1)'],
  unsupported: ["attachments", "denial", "expect(result.state?.budgetReservation).toBeUndefined()"],
  replay: ["replay", "current", "expect(runtimeBorrows).toBe(0)", 'expect(retained.status).toBe(200)'],
  steering: ["steer", "current", 'expect(await storage.list()).toEqual(before)', 'await expectAmbiguous(await send(instance, input, true), "steer", { ...original, replayed: true })'],
  stop: ["cancel", "current", 'expect(repeated).toMatchObject({ ok: false, status: 409, error: "interrupt_pending" })', 'expect(h.calls.filter(([name]) => String(name).startsWith("interrupt"))).toHaveLength(1)'],
  resume: ["continue", "current", "expect(result.statuses).toEqual([202, 200, 409])", "expect(result.replay).toEqual(result.first)"],
  submit: ["submit", "current", "expect(status.turn.id).toBe(submitted.turn.id)"],
  restart: ["resume", "current", "assert.equal(fixture.prompts.length, 1)"],
  automation: ["trigger", "current", 'await expect(f.wake(expectedRuleID, 1)).rejects.toThrow("synthetic wake failure")', 'expect((await f.stored()).runs[0]?.runID).toBe(run.runID)'],
  review: ["review", "current", "expect(secondEvidence).not.toContain(firstSnapshot.commit)", 'expect(secondEvidence).toContain(secondSnapshot.commit)'],
  publish: ["publish", "current", "expect(f.actions).toEqual(actions)", 'expect(first.status).toBe(200)'],
  jobs: ["jobs", "current", 'expect(conversationJobKindForFunction("removedLegacyHandler")).toBeUndefined()', 'expect(conversationJobKindForFunction("turnObserve")).toBe("turn:observe")'],
  edit: ["files", "candidate", "expect(editCalls).toBe(1)"],
  accounts: ["reconcile", "candidate", "expect(continued).toBe(false)", 'expect(order).toEqual(["native-start", "terminal-enter", "terminal-finish", "later-start"])'],
  wake: ["jobs", "candidate", "expect(await jobs.acknowledge(first.kind, first.token)).toBe(false)", 'expect(await jobs.acknowledge(next.kind, next.token)).toBe(true)'],
  native: ["native", "candidate", 'expect((await post(startPath, "developer", { revisionID: "11111111-1111-4111-8111-111111111111", call })).status).toBe(401)', 'expect(results).toEqual([{ requestID: "native-request", sessionID: "session", call }])'],
} as const satisfies Record<Evidence, [string, "current" | "denial" | "candidate", string, string?]>

function contains(node: ts.Node, expression: string): boolean {
  return (ts.isExpressionStatement(node) && node.expression.getText() === expression)
    || Boolean(ts.forEachChild(node, child => contains(child, expression) || undefined))
}

function hasCheck(source: ts.SourceFile, proof: Proof, assertion: string, operation?: string) {
  const complete = (node: ts.Node) => contains(node, assertion) && (!operation || contains(node, operation))
  if (proof.file.startsWith("scripts/")) return contains(source, proof.test) && complete(source)
  function matches(node: ts.Node): boolean {
    if (ts.isCallExpression(node) && ["it", "test"].includes(node.expression.getText())) {
      const [name, body] = node.arguments
      return Boolean(name && ts.isStringLiteral(name) && name.text === proof.test && body && complete(body))
    }
    return Boolean(ts.forEachChild(node, child => matches(child) || undefined))
  }
  return matches(source)
}

function checkLookupSuite(source: string, ast: ts.SourceFile) {
  const suite = ts.createSourceFile("suite.ts", source, ts.ScriptTarget.Latest, true)
  if (!contains(suite, "registerRecentRequests(authEnv, boundSession, signIn)") ||
      !contains(ast, "registerRecovery(environment, login, signIn)") ||
      !contains(ast, "await checkSelections(env, member, owner, revoke)") ||
      !contains(ast, "expect(sdk.count()).toBe(1)") ||
      !contains(ast, 'expect(await inFlight.json()).not.toHaveProperty("requests")')) throw new Error("Stale lookup suite")
}

const canonical: Record<Evidence, Proof> = proofs

function proofCommand(proof: Proof) {
  const file = proof.suite ?? proof.file
  const runner = file.startsWith("scripts/") ? "bun --no-env-file" : file.startsWith("tests/") ? "bun test" : "bun run test:workers"
  return runner + " " + file
}

function witnesses(rows: Flow[], load: Read, checks: Partial<Record<Evidence, Proof>>) {
  return Object.entries(required).map(([key, [id, host, assertion, operation]]) => {
    const proof = checks[key as Evidence]
    if (!proof?.scope.trim() || rows.find(row => row.id === id)?.[host] !== key) throw new Error("Missing proof " + key)
    const ast = ts.createSourceFile(proof.file, load(proof.file), ts.ScriptTarget.Latest, true)
    if (!hasCheck(ast, proof, assertion, operation)) throw new Error("Stale proof " + key)
    if (proof.suite !== canonical[key as Evidence].suite) throw new Error("Changed proof suite " + key)
    if (proof.suite) checkLookupSuite(load(proof.suite), ast)
    return { key, ...proof, assertion, operation, command: proofCommand(proof) }
  })
}

const planned = new Map([["delegate", 134], ["handover", 194], ["media", 470], ["interactive", 486], ["privateResult", 695]])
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

function keyCapability(id: string) {
  const delivery = /^delivery:(?:http|mcp):(.+)$/.exec(id)
  if (delivery) return conversationCapability("POST", ["messages"], delivery[1])
  if (id === "PUT:/api/agent/preferences") return "settings:write"
  if (id === "GET:/api/conversations") return "conversations:read"
  if (["GET:/api/usage", "GET:/api/limits"].includes(id)) return "usage:read"
  if (["mcp:cancel", "mcp:answer", "mcp:continue"].includes(id)) return "conversations:control"
  if (/^mcp:(status|read|wait|questions|preview_github_review)$/.test(id)) return "conversations:read"
  return conversationKeyCapability(id)
}

function conversationKeyCapability(id: string) {
  const match = /^([A-Z]+):\/api\/conversations\/:key(?:\/([^?]+))?/.exec(id)
  if (!match?.[1]) return undefined
  const path = match[2] ?? ""
  if (/^(?:debug|recovery|accounting|runtime\/upgrade|workspace\/checks\/project-setup)(?:\/|$)/.test(path)) return undefined
  return conversationCapability(match[1], path.split("/"))
}

function bind(entries: Entry[], assignments: Map<string, string>) {
  const result = entries.map(entry => {
    const workflow = assignments.get(entry.id)
    if (!workflow) throw new Error("Unmapped or duplicate " + entry.id + " in " + entry.file)
    assignments.delete(entry.id)
    // Evaluate only the repository default. No deployment is queried.
    const status = disposition(workflow)
    return { ...entry, workflow, status, apiKeyCapability: keyCapability(entry.id) }
  })
  if (assignments.size) throw new Error("Stale registration " + assignments.keys().next().value)
  return result
}

function documented(entries: Entry[], load: Read) {
  const known = new Set(entries.map(entry => entry.id))
  const routes = new Map<string, string>()
  const docs = load("README.md") + "\n" + load("docs/runbooks/api-keys.md")
  for (const match of docs.matchAll(/\b(GET|HEAD|DELETE|PATCH|PUT|POST)\s+(\/api\/[\w:/-]+)/g)) {
    const id = match[1] + ":" + match[2]
    const route = id.replace(":tenantID", ":id").replace(":keyID", ":key")
    if (!known.has(route)) throw new Error("Undocumented mapping for " + id)
    routes.set(id, route)
  }
  const runbook = load("docs/runbook.md")
  const source = load("src/workspace-features.ts")
  for (const name of ["WORKSPACE_PINNED_STARTS", "WORKSPACE_FEATURE_FLAGS"]) {
    if (!runbook.includes(name) || !source.includes("env." + name)) throw new Error("Stale flag " + name)
  }
  if (!source.includes('pinnedStarts: env.WORKSPACE_PINNED_STARTS === "true"')) throw new Error("Review pinned starts default")
  if (!load("src/branch-mcp.ts").includes('env.WORKSPACE_PINNED_STARTS !== branchMcp.enabled') ||
      !load("blood/backend/branch_mcp.blood").includes('enabled: "true"')) throw new Error("Review branch MCP default")
  return Object.fromEntries(routes)
}

const providerWorkflows = ["providerModels", "provider", "providerRetained"]

function providerRollout(load: Read) {
  const config = Bun.JSONC.parse(load("wrangler.jsonc")) as { vars?: { PROVIDER_CHANNEL_MODES?: unknown } }
  const defaultMode = config?.vars?.PROVIDER_CHANNEL_MODES
  if (defaultMode !== "off") throw new Error("Review PROVIDER_CHANNEL_MODES default")
  // Keep Worker-only dependencies out of the Bun inventory. The routing
  // freeze independently guards enabledModes, brokerEnabled and usable.
  const supported = {
    off: { model: false, agent: false, brokeredAgent: false },
    model: { model: true, agent: false, brokeredAgent: false },
    agent: { model: false, agent: true, brokeredAgent: false },
    both: { model: true, agent: true, brokeredAgent: false },
    "brokered-agent": { model: false, agent: true, brokeredAgent: true },
    "brokered-both": { model: true, agent: true, brokeredAgent: true },
  }
  return { flag: "PROVIDER_CHANNEL_MODES", defaultMode, supported, requires: "current matching provider key and alias; agent isolation must match broker mode" }
}

function disposition(id: string) {
  if (planned.has(id)) return "proposed"
  return providerWorkflows.includes(id) || id === "branch" || id === "agentPublish" ? "disabled" : "current"
}

// This freeze is independent of the catalogue: dropping a row, moving a leaf
// to an easier workflow or stripping its blockers must not erase an obligation.
function checkBaseline(rows: Flow[], load: Read) {
  const expected = new Map(Object.entries(baseline.obligations))
  for (const row of rows) {
    const obligation = expected.get(row.id)
    if (!obligation) throw new Error("Missing reviewed oracle " + row.id)
    if (obligation !== obligationKey(row)) throw new Error("Changed obligation " + row.id)
    expected.delete(row.id)
  }
  if (expected.size) throw new Error("Missing workflow " + expected.keys().next().value)
  const signatures = routingSignatures(load)
  if (Object.keys(signatures).length !== Object.keys(baseline.routing).length) throw new Error("Changed routing inventory")
  for (const [file, signature] of Object.entries(baseline.routing)) {
    if (signatures[file] !== signature) throw new Error("Unreviewed routing or permissions in " + file)
  }
}

export function obligationKey(row: Flow) {
  const values = [row.owner, row.authorizer, row.mode, row.outcome, row.negative, row.gaps, [...row.entries].sort()]
  if (row.current || row.candidate || row.denial) values.push([row.current ?? "", row.candidate ?? "", row.denial ?? ""])
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 24)
}

export function inventory(rows = flows, load: Read = read, checks: Partial<Record<Evidence, Proof>> = proofs) {
  const entries = discover(load)
  const registrations = reconcile(rows, entries)
  const documentation = documented(entries, load)
  const evidence = witnesses(rows, load, checks)
  checkBaseline(rows, load)
  const rollout = providerRollout(load)
  const workflows = rows.map(row => ({
    ...row, required: true, status: disposition(row.id),
    ...(providerWorkflows.includes(row.id) ? { rollout } : {}),
    oracle: { positive: row.outcome, negative: row.negative, authority: row.record, responsible: row.owner },
    requiredCapabilities: [row.mode, row.authorizer, row.approval],
    profiles: {
      current: { evidence: row.current ? "partial synthetic" : "missing", blockers: [...new Set([477, ...row.gaps.filter(issue => issue !== 458 && issue !== 487)])] },
      standalone: { evidence: row.candidate ? "partial synthetic" : "missing", blockers: [...new Set([477, 456, ...row.gaps])] },
    },
  }))
  const conditions = {
    ...Object.fromEntries(providerWorkflows.map(id => [id, rollout])),
    "browser:GET:/api/agent/preferences": "Selected browser workspace with agent.configure",
    "browser:PUT:/api/agent/preferences": "Selected browser workspace with agent.configure",
    branch: "WORKSPACE_PINNED_STARTS=true and tenant rollout",
    agentPublish: "Retired; authorized requests receive 409",
    "rollout:nameSuggestions": "Enabled unless restricted by WORKSPACE_FEATURE_FLAGS",
    "slack:review": "CHECK_SLACK_CHANNEL_ID or allowlisted review-only access via SLACK_ALLOWED_CHANNELS",
    "slack:workspace": "CHECK_SLACK_CHANNEL_ID required for workspace changes, checks and publication",
    "prefix:/api/auth/": "Better Auth provider-owned endpoints beyond the enumerated application routes require #477 review",
  }
  const permissions = {
    apiKey: API_KEY_CAPABILITIES,
    workspace: Object.fromEntries((["member", "legacy", "admin", "owner"] as const).map(role => [role, workspacePermissions(role)])),
  }
  return { basis: baseline.basis, registrations, documentation, evidence, workflows, permissions, conditions,
    benchmark: { protocol: "bench/hybrid/acceptance.json", issue: 468, measuredHere: false },
    qualification: { issue: 477, current: "Workers", standalone: "Bun/PGlite", verifiedHere: false },
  }
}

export function qualify(report: ReturnType<typeof inventory>) {
  const expected = new Set(Object.keys(baseline.obligations))
  for (const row of report.workflows) {
    if (!expected.delete(row.id)) throw new Error("Unrecognized or repeated workflow " + row.id)
  }
  if (expected.size) throw new Error("Incomplete qualification inventory")
  const blocked = { current: 0, standalone: 0 }
  let first = ""
  for (const row of report.workflows) {
    for (const profile of ["current", "standalone"] as const) {
      const status = row.profiles[profile]
      // There is no verifier for host receipts in this source inventory.
      if (!status.blockers.length || status.evidence === "verified") throw new Error("Unsupported qualification claim " + row.id)
      blocked[profile]++
      first ||= row.outcome + " (" + status.evidence + " evidence, " + status.blockers.map(id => "#" + id).join(", ") + ")"
    }
  }
  if (first) throw new Error("Unqualified workflows, current " + blocked.current + ", standalone " + blocked.standalone +
    ". First gap: " + first + ". Use --json for owners, evidence and blockers.")
}

// Registration is not authorization. Keep the browser boundary beside its
// delegated HTTP routes; their URL alone says nothing about API key access.
function callers({ registrations }: ReturnType<typeof inventory>) {
  const operations = registrations.filter(row =>
    ["resume", "observe", "questions", "approval", "cancel", "steer"].includes(row.workflow) || row.id === "slack:status")
  return {
    scope: "Source registrations only. See docs/objectives.md#caller-continuity for access and evidence.",
    objective: registrations.filter(row => row.workflow === "goal"),
    conversationOrTurn: {
      web: operations.filter(row => row.id.startsWith("browser:")),
      slack: operations.filter(row => row.id.startsWith("slack:")),
      cli: operations.filter(row => row.id.startsWith("cli:")),
      mcp: operations.filter(row => /^(mcp:|delivery:mcp:)/.test(row.id)),
      publicAPI: operations.filter(row => /^(GET|POST):\/api\/conversations\b|^delivery:http:/.test(row.id)),
    },
  }
}

async function main(args: string[]) {
  if (args.some(arg => !["--json", "--qualify", "--matrix", "--callers"].includes(arg))) throw new Error("Use --json, --matrix, --callers or --qualify")
  if (args.includes("--callers") && args.includes("--matrix")) throw new Error("Choose --callers or --matrix")
  const report = inventory()
  if (args.includes("--matrix")) {
    const matrix = await evidenceMatrix(report)
    console.log(JSON.stringify(matrix, null, 2))
    if (matrix.sourceReviewRequired) throw new Error("Review failed, missing or altered local evidence")
    if (args.includes("--qualify")) throw new Error("Blocked #468: " + matrix.matched.reason)
    return
  }
  if (args.includes("--callers")) console.log(JSON.stringify(callers(report), null, 2))
  else console.log(args.includes("--json") ? JSON.stringify(report, null, 2) :
    report.registrations.length + " source entries, " + report.workflows.length + " workflows, " + report.evidence.length +
    " check references. No tests executed. Current and standalone profiles blocked. Use --json for details.")
  if (args.includes("--qualify")) qualify(report)
}

if (import.meta.main) {
  try {
    await main(Bun.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Workflow check failed")
    process.exitCode = 1
  }
}
