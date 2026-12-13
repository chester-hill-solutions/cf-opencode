import ts from "typescript"
import { scanTenancyBoundaries } from "../check-tenancy-boundaries"
import { requiredWorkerSignals } from "../lib/worker-telemetry.mjs"

export const rules = {
  tenancy: {
    owner: "Workspace access", confidence: "high", reason: "A tenant boundary check found a new legacy fallback.",
    fix: "Resolve the authenticated agent and reject missing scope.", test: "Try a second tenant and assert no state is read or written.",
  },
  access: {
    owner: "API", confidence: "medium", reason: "An exported mutation handler has no recognized local authority check or verified actor parameter.",
    fix: "Verify upstream middleware or enforce workspace access before dispatch.", test: "Deny an anonymous caller and a revoked member before mutation.",
  },
  dispatch: {
    owner: "API", confidence: "medium", reason: "An API branch can now return before shared request middleware.",
    fix: "Use withApiAccess or verify the independent ingress guard.", test: "Reject a missing or invalid credential before any side effect.",
  },
  middleware: {
    owner: "API", confidence: "high", reason: "A required request middleware call disappeared.",
    fix: "Restore or review the request boundary.", test: "Exercise revoked membership, incorrect scope and a valid caller.",
  },
  telemetry: {
    owner: "Worker observability", confidence: "medium", reason: "No recognized trace or lifecycle event in a new mutation handler.",
    fix: "Check caller coverage, then add a bounded event or withSpan if needed.", test: "Verify failure is observable without logging inputs or exceptions.",
  },
  signal: {
    owner: "Worker observability", confidence: "high", reason: "The Worker telemetry contract lost a required signal.",
    fix: "Restore the signal or review the contract with downstream consumers.", test: "Run bun run check:telemetry and exercise the failure path.",
  },
} as const

export type Issue = { rule: keyof typeof rules; line: number; parent?: true }
type Candidate = Issue & { identity: string }
const methods = new Set(["POST", "PUT", "DELETE", "PATCH"])
const access = /^(?:withApiAccess|authenticate\w*|authorize\w*|require\w*(?:Access|Owner|Grant)|verify\w*|workspaceManager|browserWorkBoundary)$/
const signal = /^(?:withSpan|logEvent|enterSpan|startActiveSpan|emit\w*(?:Telemetry|Lifecycle))$/
const middleware = new Map([
  ["src/index.ts", ["withApiAccess"]],
  ["src/request-middleware.ts", ["authenticateRequest", "browserWorkBoundary", "withSessionCookies"]],
])

// Inspect calls, not comments, arbitrary strings or sibling functions.
function operation(body: ts.Block) {
  const calls = new Set<string>()
  let mutation: ts.Node | undefined
  function visit(node: ts.Node) {
    if (ts.isFunctionLike(node)) return
    if (ts.isCallExpression(node)) calls.add(node.expression.getText().split(".").pop() ?? "")
    if (ts.isBinaryExpression(node) && ts.isStringLiteralLike(node.right) &&
      methods.has(node.right.text) && ts.isPropertyAccessExpression(node.left) && node.left.name.text === "method") {
      mutation ??= node
    }
    ts.forEachChild(node, visit)
  }
  visit(body)
  return { calls: [...calls], mutation }
}

function requestHandler(fn: ts.FunctionDeclaration, types: (string | undefined)[]) {
  return fn.modifiers?.some(item => item.kind === ts.SyntaxKind.ExportKeyword) &&
    types.includes("Request") && types.includes("Env")
}

function inspectHandler(fn: ts.FunctionDeclaration, source: ts.SourceFile): Candidate[] {
  const types = fn.parameters.map(p => p.type?.getText())
  if (!fn.body || !requestHandler(fn, types)) return []
  const { calls, mutation } = operation(fn.body)
  if (!mutation) return []
  const identity = fn.name?.text ?? "default"
  const line = source.getLineAndCharacterOfPosition(mutation.getStart()).line + 1
  const issues: Candidate[] = []
  if (!calls.some(call => access.test(call)) && !types.some(t => t === "AuthActor" || t === "ApiAccess")) {
    issues.push({ rule: "access", line, identity })
  }
  if (!calls.some(call => signal.test(call))) issues.push({ rule: "telemetry", line, identity })
  return issues
}

// Signed ingress is valid. A new direct target outside withApiAccess still
// needs someone to verify the independent credential or signature boundary.
function earlyDispatch(fn: ts.FunctionDeclaration, source: ts.SourceFile) {
  const issues: Candidate[] = []
  function visit(node: ts.Node) {
    if (ts.isFunctionLike(node)) return
    if (ts.isReturnStatement(node) && node.expression) {
      const value = ts.isAwaitExpression(node.expression) ? node.expression.expression : node.expression
      if (!ts.isCallExpression(value)) return
      const identity = value.expression.getText()
      if (identity !== "withApiAccess") {
        issues.push({ rule: "dispatch", identity, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 })
      }
    }
    ts.forEachChild(node, visit)
  }
  if (fn.body && fn.name?.text === "apiRoute") visit(fn.body)
  return issues
}

function inspect(path: string, text: string) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const issues: Candidate[] = []
  for (const stmt of source.statements) {
    if (!ts.isFunctionDeclaration(stmt)) continue
    issues.push(...inspectHandler(stmt, source))
    if (path === "src/index.ts") issues.push(...earlyDispatch(stmt, source))
  }
  const contract: Candidate[] = []
  const required = middleware.get(path)
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && required?.includes(node.expression.getText())) {
      contract.push({ rule: "middleware", line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        identity: node.expression.getText() })
    }
    ts.forEachChild(node, visit)
  }
  if (required) visit(source)
  for (const { call, line } of requiredWorkerSignals(path, text)) {
    if (line) contract.push({ rule: "signal", line, identity: call })
  }
  for (const hit of scanTenancyBoundaries([{ path, text }]).violations) {
    if (hit.line) issues.push({ rule: "tenancy", line: hit.line, identity: hit.rule })
  }
  return { issues, contract }
}

// Compare occurrences so moved code and existing debt do not create a queue
// item. Only closed rule IDs and locations leave the scanner.
function introduced(current: Candidate[], previous: Candidate[], parent = false): Issue[] {
  const counts = new Map<string, number>()
  const key = (hit: Candidate) => hit.rule + "/" + hit.identity
  for (const hit of previous) counts.set(key(hit), (counts.get(key(hit)) ?? 0) + 1)
  const issues: Issue[] = []
  for (const hit of current) {
    const prior = counts.get(key(hit)) ?? 0
    if (prior) counts.set(key(hit), prior - 1)
    else issues.push({ rule: hit.rule, line: hit.line, ...(parent ? { parent: true as const } : {}) })
  }
  return issues
}

export function reviewFile(path: string, before: string, after: string): Issue[] {
  const old = inspect(path, before)
  const next = inspect(path, after)
  return [...introduced(next.issues, old.issues), ...introduced(old.contract, next.contract, true)]
}
