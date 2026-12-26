import { bloodEntries, bloodPaths } from "./blood"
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

function browserPaths(node: ts.Expression | undefined, add: Emit) {
  for (const item of keys(node)) {
    if (!ts.isPropertyAssignment(item.node) || !ts.isArrayLiteralExpression(item.node.initializer)) throw new Error("Dynamic browser routes")
    for (const pattern of item.node.initializer.elements) {
      if (!ts.isRegularExpressionLiteral(pattern)) throw new Error("Dynamic browser allowlist")
      for (const path of expand(pattern.text)) add("browser:" + item.name + ":" + (path || "state"), pattern)
    }
  }
}

function delivery(node: ts.Node, add: Emit, surface: string) {
  each(node, child => {
    if (!ts.isArrayLiteralExpression(child)) return
    for (const member of child.elements) add("delivery:" + surface + ":" + literal(member), member)
  })
}

function nativeTool(argument: ts.Expression | undefined, add: Emit) {
  if (!argument) throw new Error("Missing native descriptor")
  if (argument.getText() === "descriptor") return
  if (!ts.isObjectLiteralExpression(argument) || argument.properties[0]?.getText() !== "...descriptor") {
    throw new Error("Unmapped native tool")
  }
  nativeFields(argument, add)
}

function nativeFields(argument: ts.ObjectLiteralExpression, add: Emit) {
  for (const field of argument.properties.slice(1)) {
    if (field.name?.getText() === "description") continue
    if (!ts.isPropertyAssignment(field) || field.name.getText() !== "name") throw new Error("Unmapped native tool")
    add("tool:" + literal(field.initializer), field)
  }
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
  const paths = bloodPaths(load)
  scan("src/agent-credential-consent.ts", node => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === "agentCredentialConsentApiPath") {
      paths.set(node.name.getText(), literal(node.initializer))
    }
  })
  function pathValue(node: ts.Expression | undefined): string {
    if (!node) throw new Error("Missing path")
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => pathValue(span.expression) + span.literal.text).join("")
    return paths.get(node.getText()) ?? literal(node)
  }
  for (const file of ["src/index.ts", "src/fetch-router.ts"]) scan(file, (node, add) => {
    if (ts.isIfStatement(node)) workerGuard(node, add)
    if (ts.isBinaryExpression(node) && node.left.getText() === "url.pathname") {
      add("entry:" + pathValue(node.right), node)
    }
    if (ts.isCallExpression(node) && node.expression.getText() === "url.pathname.startsWith") {
      add("prefix:" + pathValue(node.arguments[0]), node)
    }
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
  scan("src/conversation/workspace-file-tools.ts", (node, add) => {
    if (ts.isSourceFile(node)) workspaceTools(node, add)
  })
  scan("src/conversation/native-check-tools.ts", (node, add) => {
    if (ts.isCallExpression(node) && node.expression.getText() === "tool") nativeTool(node.arguments[0], add)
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
  scan("src/mcp.ts", (node, add) => {
    if (ts.isPropertyAssignment(node) && node.name.getText() === "delivery" && node.initializer.getText().endsWith(".optional()")) {
      delivery(node, add, "mcp")
    }
  })
  return found.concat(bloodEntries(load), delegated(load))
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
