import ts from "typescript"
import { delegated } from "./delegated"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

export type Read = (path: string) => string
export const read: Read = path => readFileSync(resolve(import.meta.dir, "../../..", path), "utf8")
export type Entry = { id: string; file: string; line: number }
type Emit = (id: string, node: ts.Node) => void

function keys(node: ts.Expression | undefined) {
  if (!node || !ts.isObjectLiteralExpression(node)) throw new Error("Unsupported registry")
  return node.properties.map(property => {
    const name = property.name
    if (!name || !(ts.isIdentifier(name) || ts.isStringLiteral(name))) throw new Error("Dynamic registry key")
    return { name: name.text, node: property }
  })
}

function literal(node: ts.Node | undefined) {
  if (node && ts.isStringLiteralLike(node)) return node.text
  throw new Error("Unmapped dynamic registration")
}

function each(node: ts.Node, visit: (child: ts.Node) => void) {
  visit(node)
  ts.forEachChild(node, child => each(child, visit))
}

// The Worker uses guards and forwards, not one route object. Retain the full
// discriminating path and method. A delegated prefix is not proof of its leaves.
function guardParts(node: ts.IfStatement) {
  const values: string[] = []
  each(node.expression, child => {
    if (!ts.isBinaryExpression(child)) return
    const left = child.left.getText()
    if (/^(?:suffix|parts)\[\d+\]$|^suffix\.join\("\/"\)$|^section$/.test(left) && ts.isStringLiteral(child.right)) {
      values.push(child.right.text)
    }
  })
  return values
}

function requestMethods(node: ts.Node) {
  const methods = new Set<string>()
  each(node, child => {
    if (ts.isBinaryExpression(child) && child.left.getText() === "request.method") methods.add(literal(child.right))
  })
  return methods
}

function workspaceChoices(node: ts.IfStatement, add: Emit, path: string, choices: string) {
  for (const member of choices.matchAll(/"([^"]+)"/g)) {
    const id = path + "/" + member[1]
    if (member[1] === "profile" || member[1] === "discard") {
      const allowed = node.thenStatement.getText().match(/suffix\[1\] === "profile" \? \[([^\]]+)\] : \[([^\]]+)\]/)
      const methods = allowed?.[member[1] === "profile" ? 1 : 2]
      if (!methods) throw new Error("Unknown workspace methods")
      for (const method of methods.matchAll(/"([^"]+)"/g)) add(method[1] + ":" + id, node)
    } else add("forward:" + id, node)
  }
}

function routeMethods(node: ts.IfStatement, first: string | undefined) {
  if (first === "messages/replay") return requestMethods(node.thenStatement)
  if (first === "native-check") {
    // The path and method rejection guards are separate in these helpers.
    if (!ts.isBlock(node.parent)) throw new Error("Review method")
    const methods = requestMethods(node.parent)
    if (!methods.size) throw new Error("Missing route method")
    return methods
  }
  const methods = requestMethods(node)
  if (!methods.size) methods.add("forward")
  return methods
}

function workerGuard(node: ts.IfStatement, add: Emit) {
  const guard = node.expression.getText()
  const values = guardParts(node)
  if (values[0] === "api" && values[1] === "conversations") return // reject unrelated requests
  if (!values.length && !guard.includes("suffix.length === 0")) return
  if (guard.includes("response.ok")) return // post-forward registry bookkeeping
  if (values[0] === "opencode" && guard.includes("section")) {
    if (!node.thenStatement.getText().includes("isOnboardingProxyPath(")) throw new Error("Unreviewed proxy")
    add("prefix:/api/onboarding/opencode/", node)
    return
  }
  emitRoute(node, add, values)
}

function emitRoute(node: ts.IfStatement, add: Emit, values: string[]) {
  const guard = node.expression.getText()
  const prefix = guard.includes("suffix") ? "/api/conversations/:key" : guard.includes("section") ? "/api/onboarding" : "/api"
  const path = [prefix, ...values].join("/") + (values[0] === "permissions" ? "/:id" : "")
  const choices = guard.match(/\[("[^\]]+")\]\.includes\((?:String\()?suffix\[1\]/)?.[1]
  if (choices) return workspaceChoices(node, add, path, choices)
  for (const method of routeMethods(node, values[0])) add(method + ":" + path, node)
}

function workspaceManifest(ast: ts.SourceFile) {
  const manifest = new Map<string, string>()
  each(ast, node => {
    if (!ts.isVariableDeclaration(node) || node.name.getText() !== "workspaceToolNames") return
    const call = node.initializer
    if (!call || !ts.isCallExpression(call) || call.expression.getText() !== "Object.freeze") throw new Error("Unsupported workspace tool manifest")
    for (const tool of keys(call.arguments[0])) {
      if (!ts.isPropertyAssignment(tool.node) || manifest.has(tool.name)) throw new Error("Unsupported workspace tool " + tool.name)
      manifest.set(tool.name, literal(tool.node.initializer))
    }
  })
  return manifest
}

function readToolObject(ast: ts.SourceFile) {
  const factory = ast.statements.filter(ts.isFunctionDeclaration).find(fn => fn.name?.text === "readFileTool")
  const statements = factory?.body?.statements
  const first = statements?.[0]
  if (statements?.length !== 1 || !first || !ts.isReturnStatement(first)) throw new Error("Unsupported workspace tool factory")
  return first.expression
}

function workspaceToolName(input: ts.Expression | undefined, ast: ts.SourceFile) {
  // Only the read registration delegates to a factory.
  if (input && ts.isCallExpression(input) && input.expression.getText() === "readFileTool") input = readToolObject(ast)
  const names = keys(input).filter(item => item.name === "name")
  const name = names[0]?.node
  if (names.length !== 1 || !name || !ts.isPropertyAssignment(name)) throw new Error("Missing workspace tool name")
  return name.initializer
}

function checkRegistryUse(node: ts.Node) {
  if (!ts.isIdentifier(node) || node.text !== "tools" || ts.isParameter(node.parent)) return
  const member = node.parent
  if (ts.isPropertyAccessExpression(member) && member.getText() === "tools.add" &&
      ts.isCallExpression(member.parent) && member.parent.expression === member) return
  throw new Error("Unsupported workspace tool registration")
}

function workspaceTools(ast: ts.SourceFile, add: Emit) {
  const manifest = workspaceManifest(ast)
  each(ast, node => {
    checkRegistryUse(node)
    if (!ts.isCallExpression(node) || node.expression.getText() !== "tools.add") return
    if (node.arguments.length !== 1) throw new Error("Unsupported workspace tool registration")
    const name = workspaceToolName(node.arguments[0], ast)
    if (!ts.isPropertyAccessExpression(name) || name.expression.getText() !== "workspaceToolNames") {
      throw new Error("Undeclared workspace tool " + name.getText())
    }
    const key = name.name.text
    const id = manifest.get(key)
    if (!id) throw new Error("Undeclared or duplicate workspace tool " + key)
    manifest.delete(key)
    add("tool:" + id, node)
  })
  if (manifest.size) throw new Error("Unregistered tool:" + manifest.values().next().value)
}

function jobs(node: ts.Expression, add: Emit) {
  for (const job of keys(node)) {
    if (!ts.isPropertyAssignment(job.node)) throw new Error("Unsupported job")
    const fields = keys(job.node.initializer)
    const handler = fields.find(f => f.name === "fn")?.node
    const id = fields.find(f => f.name === "id")?.node
    if (!id || !ts.isPropertyAssignment(id) || literal(id.initializer) !== job.name || !handler || !ts.isPropertyAssignment(handler)) {
      throw new Error("Unmapped job " + job.name)
    }
    add("job:" + job.name + "/" + literal(handler.initializer), job.node)
  }
}

function browserPaths(node: ts.Expression | undefined, add: Emit) {
  for (const item of keys(node)) {
    if (!ts.isPropertyAssignment(item.node) || !ts.isArrayLiteralExpression(item.node.initializer)) throw new Error("Dynamic browser routes")
    for (const pattern of item.node.initializer.elements) {
      if (!ts.isRegularExpressionLiteral(pattern)) throw new Error("Dynamic browser allowlist")
      for (const path of expand(pattern.text)) add("browser:" + item.name + ":" + (path || "state"), pattern)
    }
  }
}

function alerts(node: ts.FunctionDeclaration, add: Emit) {
  if (!node.body) throw new Error("Missing alerts handler")
  const guard = node.body.statements[0]
  if (!guard || !ts.isIfStatement(guard)) throw new Error("Missing alert discriminator")
  const [segment] = guardParts(guard)
  if (!segment) throw new Error("Dynamic alerts route")
  for (const method of requestMethods(node.body)) add(method + ":/api/" + segment, node)
}

function interaction(node: ts.IfStatement, add: Emit) {
  const body = node.thenStatement
  if (!ts.isReturnStatement(body) || !body.expression || !ts.isTemplateExpression(body.expression)) throw new Error("Unmapped interaction")
  const template = body.expression
  const [span] = template.templateSpans
  if (template.templateSpans.length !== 1 || span?.expression.getText() !== "encodeURIComponent(id)") throw new Error("Dynamic interaction")
  add("POST:/api/conversations/:key" + template.head.text + ":id" + span.literal.text, node)
}

function delivery(node: ts.Node, add: Emit, surface: string) {
  each(node, child => {
    if (!ts.isArrayLiteralExpression(child)) return
    for (const member of child.elements) add("delivery:" + surface + ":" + literal(member), member)
  })
}

function admission(node: ts.Node, add: Emit, value: (node: ts.Expression) => string) {
  each(node, child => {
    if (ts.isBinaryExpression(child) && child.left.getText() === "parts[3]") add("admission:" + literal(child.right), child)
    if (!ts.isArrayLiteralExpression(child)) return
    for (const expr of child.elements) {
      const path = ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) && expr.getText().endsWith(".slice(1)")
        ? value(expr.expression.expression).slice(1) : literal(expr)
      add("admission:" + path, expr)
    }
  })
}

// These dynamic registrations have a bounded shape. Require both the router
// and its matching handler before emitting the parameterized operations.
function providerRoutes(ast: ts.SourceFile, add: Emit) {
  const handlers = ast.statements.filter(ts.isFunctionDeclaration)
  const models = handlers.find(item => item.name?.text === "models")
  const retained = handlers.find(item => item.name?.text === "retained")
  const source = ast.getText()
  if (!models?.body?.getText().includes('path === "/v1/models/" + grant.alias') ||
      !source.includes('operation.startsWith("GET /v1/models")) return models(grant, url.pathname)')) {
    throw new Error("Unmapped provider model alias")
  }
  add("GET:/v1/models/:alias", models)
  retainedRoutes(retained, source, add)
}

function retainedRoutes(retained: ts.FunctionDeclaration | undefined, source: string, add: Emit) {
  const body = retained?.body?.getText() ?? ""
  if (!retained || !body.includes(String.raw`/^\/v1\/responses\/(resp_[a-f0-9]{64})(\/cancel)?$/.exec(path)`) ||
      !body.includes('request.method !== (parts[2] ? "POST" : "GET")') ||
      !source.includes("return await retained(request, env, grant, url.pathname)")) {
    throw new Error("Unmapped provider response route")
  }
  add("GET:/v1/responses/:id", retained)
  add("POST:/v1/responses/:id/cancel", retained)
}

function workspaceSubcommands(node: ts.FunctionDeclaration, add: Emit) {
  if (!node.body) throw new Error("Missing Slack workspace handler")
  for (const statement of node.body.statements) {
    if (!ts.isIfStatement(statement)) continue
    const guard = statement.expression
    if (ts.isBinaryExpression(guard) && guard.left.getText() === "args" &&
        guard.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
      add("slack:workspace:" + literal(guard.right), guard)
    }
  }
}

const plugins = [
  "agent-capabilities/server", "agent-capabilities/credential-use-spec", "agent-capabilities/credential-consent-spec", "agent-capabilities/workspace-status",
  "repository-inspection/server", "secret-request/server", "harness-feedback/server",
]

export function discover(load: Read = read) {
  const found: Entry[] = []
  function scan(file: string, visit: (node: ts.Node, add: Emit) => void) {
    const ast = ts.createSourceFile(file, load(file), ts.ScriptTarget.Latest, true)
    const add: Emit = (id, node) => {
      found.push({ id, file, line: ast.getLineAndCharacterOfPosition(node.getStart()).line + 1 })
    }
    each(ast, node => visit(node, add))
  }
  const paths = new Map<string, string>()
  for (const file of ["agent-credential-consent", "workspace-access", "automation-webhook-route", "harness-feedback-contract", "ticket-intake", "workspace-github-ci", "workspace-project-setup-report"]) {
    scan("src/" + file + ".ts", node => {
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isStringLiteral(node.initializer)) {
        paths.set(node.name.getText(), node.initializer.text)
      }
    })
  }
  function pathValue(node: ts.Expression | undefined): string {
    if (!node) throw new Error("Missing path")
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => pathValue(span.expression) + span.literal.text).join("")
    return paths.get(node.getText()) ?? literal(node)
  }
  scan("src/workspace-project-setup-report.ts", node => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === "WORKSPACE_PROJECT_SETUP_INTENT_PATH") {
      const expr = node.initializer
      if (expr && ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        paths.set(node.name.getText(), pathValue(expr.left) + pathValue(expr.right))
      }
    }
  })
  for (const file of ["src/index.ts", "src/fetch-router.ts"]) scan(file, (node, add) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "isManualAdmission") admission(node, add, pathValue)
    if (ts.isIfStatement(node)) workerGuard(node, add)
    if (ts.isBinaryExpression(node) && node.left.getText() === "url.pathname") {
      add("entry:" + pathValue(node.right), node)
    }
    if (ts.isCallExpression(node) && node.expression.getText() === "url.pathname.startsWith") {
      add("prefix:" + pathValue(node.arguments[0]), node)
    }
  })
  scan("src/provider-channel/routes.ts", (node, add) => {
    if (ts.isSourceFile(node)) providerRoutes(node, add)
    if (ts.isStringLiteral(node) && /^[A-Z]+ \/v1\//.test(node.text)) add(node.text.replace(" ", ":"), node)
  })
  scan("tools/cli/main.ts", (node, add) => {
    if (ts.isCaseClause(node) && node.parent.parent.expression.getText() === "command") add("cli:" + literal(node.expression), node)
    if (ts.isBinaryExpression(node) && node.left.getText() === "command") add("cli:" + literal(node.right), node)
  })
  for (const file of ["src/mcp.ts", "src/branch-mcp.ts", "src/branch-status-app.ts"]) {
    scan(file, (node, add) => {
      if (!ts.isCallExpression(node)) return
      if (node.expression.getText().endsWith(".registerTool")) add("mcp:" + literal(node.arguments[0]), node)
      if (node.expression.getText().endsWith(".registerResource")) add("resource:" + literal(node.arguments[0]), node)
      if (node.expression.getText().endsWith(".registerPrompt")) add("prompt:" + literal(node.arguments[0]), node)
    })
  }
  scan("scripts/build-ui.ts", (node, add) => {
    if (ts.isPropertyAssignment(node) && node.name.getText() === "output") add("web:" + literal(node.initializer), node)
  })
  scan("src/slack-workspace-commands.ts", (node, add) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "workspaceControl") workspaceSubcommands(node, add)
  })
  scan("src/slack-commands.ts", (node, add) => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === "COMMANDS") {
      for (const command of keys(node.initializer)) add("slack:" + command.name, command.node)
    }
  })
  scan("src/conversation/job-descriptors.ts", (node, add) => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === "JOBS" && node.initializer) {
      jobs(ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer, add)
    }
  })
  scan("src/conversation/workspace-file-tools.ts", (node, add) => {
    if (ts.isSourceFile(node)) workspaceTools(node, add)
  })
  const nativePrefixes: string[] = []
  scan("src/conversation/native-check-tools.ts", (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === "prefix") {
      const value = node.initializer
      if (!value || !ts.isConditionalExpression(value)) throw new Error("Dynamic native tool prefix")
      nativePrefixes.push(literal(value.whenTrue), literal(value.whenFalse))
    }
  })
  scan("src/conversation/native-check-tools.ts", (node, add) => {
    if (ts.isCallExpression(node) && node.expression.getText() === "tool") {
      const argument = node.arguments[0]
      if (argument && ts.isStringLiteral(argument)) return add("tool:" + argument.text, node)
      if (!argument || !ts.isBinaryExpression(argument) || argument.left.getText() !== "prefix") throw new Error("Unmapped native tool")
      for (const prefix of nativePrefixes) add("tool:" + prefix + literal(argument.right), node)
    }
  })
  for (const name of plugins) {
    scan("runtime/opencode/" + name + ".ts", (node, add) => {
      if (ts.isPropertyAssignment(node) && node.name.getText() === "name" && !node.initializer.getText().startsWith("Schema.")) add("tool:" + literal(node.initializer), node)
    })
  }
  scan("src/agent-tool-route.ts", (node, add) => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === "AGENT_PATHS") {
      const paths = node.initializer && ts.isNewExpression(node.initializer) && node.initializer.arguments?.[0]
      if (!paths || !ts.isArrayLiteralExpression(paths)) throw new Error("Unsupported agent routes")
      for (const path of paths.elements) add("agent:" + pathValue(path), path)
    }
  })
  scan("src/browser-work-scope.ts", (node, add) => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === "browserPaths") {
      browserPaths(node.initializer, add)
    }
    if (ts.isStringLiteral(node) && /^(GET |POST )?\/api\//.test(node.text)) add("boundary:" + node.text.replace(" ", ":"), node)
  })
  scan("src/conversation/slack-adapter.ts", (node, add) => {
    if (ts.isMethodDeclaration(node) && node.name.getText() === "onEvent") add("slack:event", node)
    if (ts.isVariableDeclaration(node) && node.name.getText() === "hasImage") add("slack:image", node)
  })
  scan("src/workspace-features.ts", (node, add) => {
    if (ts.isReturnStatement(node) && node.expression && ts.isObjectLiteralExpression(node.expression)) {
      for (const flag of keys(node.expression)) add("rollout:" + flag.name, flag.node)
    }
  })
  scan("src/request-middleware.ts", (node, add) => {
    if (ts.isBinaryExpression(node) && node.left.getText() === "url.pathname") add("entry:" + pathValue(node.right), node)
  })
  scan("src/index-messages.ts", (node, add) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "messageDeliveryError") delivery(node, add, "http")
  })
  scan("src/mcp.ts", (node, add) => {
    if (ts.isPropertyAssignment(node) && node.name.getText() === "delivery" && node.initializer.getText().endsWith(".optional()")) {
      delivery(node, add, "mcp")
    }
  })
  scan("src/worker-routes.ts", (node, add) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "alertsRoute") alerts(node, add)
    if (ts.isIfStatement(node) && node.expression.getText().includes("kind ===")) interaction(node, add)
  })
  scan("src/worker-routes.ts", (node, add) => {
    if (ts.isStringLiteral(node) && node.text === "/questions") add("GET:/api/conversations/:key/questions", node)
    if (ts.isStringLiteral(node) && node.text === "https://conversation/turns") add("GET:/api/conversations/:key/turns", node)
    if (ts.isTemplateExpression(node) && node.head.text === "https://conversation/turns/") add("GET:/api/conversations/:key/turns/:id", node)
    if (ts.isTemplateExpression(node) && node.templateSpans[0]?.literal.text === "/reply") add("GET:/api/conversations/:key/turns/:id/reply", node)
  })
  scan("src/agent-name-route.ts", (node, add) => {
    if (ts.isStringLiteral(node) && /^[A-Z]+ \/api\//.test(node.text)) add(node.text.replace(" ", ":"), node)
  })
  scan("src/workspace-team-route.ts", (node, add) => {
    if (!ts.isVariableDeclaration(node) || node.name.getText() !== "actions") return
    for (const action of keys(node.initializer)) add(action.name.replace(" ", ":/api/workspace/"), action.node)
  })
  return found.concat(delegated(load))
}

// Only the bounded, anchored grammar of browserPaths. A new pattern form needs review.
function expand(pattern: string): string[] {
  if (!pattern.startsWith("/^") || !pattern.endsWith("$/")) throw new Error("Unanchored browser path")
  const body = pattern.slice(2, -2).replaceAll("\\/", "/").replaceAll("[^/]+", ":id")
  function alternatives(text: string): string[] {
    const match = /\(\?:([^()]+)\)(\?)?/.exec(text)
    if (!match) {
      if (!/^[a-z0-9:/-]*$/.test(text)) throw new Error("Unsupported browser path: " + text)
      return [text]
    }
    const choices = (match[1] ?? "").split("|")
    if (match[2]) choices.push("")
    return choices.flatMap(choice => alternatives(text.replace(match[0], choice)))
  }
  return [...new Set(alternatives(body))]
}
