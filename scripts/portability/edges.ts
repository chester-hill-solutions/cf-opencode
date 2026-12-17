import { readFileSync } from "node:fs"
import ts from "typescript"

export interface Edge {
  specifier: string
  line: number
}

function moduleName(node: ts.Node | undefined): string {
  if (node && (ts.isAsExpression(node) || ts.isParenthesizedExpression(node))) return moduleName(node.expression)
  if (node && ts.isStringLiteralLike(node)) return node.text
  return "<computed import>"
}

function moduleEdge(node: ts.Node) {
  if (ts.isImportDeclaration(node)) {
    return moduleName(node.moduleSpecifier)
  }
  if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
    return moduleName(node.moduleSpecifier)
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return moduleName(node.argument.literal)
  }
  if (ts.isExternalModuleReference(node)) return moduleName(node.expression)
  return undefined
}

function loadEdge(node: ts.Node) {
  if (!ts.isCallExpression(node)) return undefined
  const loader = node.expression
  if (loader.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(loader) && loader.text === "require")) {
    return moduleName(node.arguments[0])
  }
  return undefined
}

// Worker ambient types can enter declarations without any explicit module specifier.
const ambient = /^(?:FixedLengthStream|DurableObject\w*|D1(?:Database|Result|PreparedStatement|DatabaseSession)|R2(?:Bucket|Object\w*|MultipartUpload)|KVNamespace|ExecutionContext|ExportedHandler|Fetcher|ScheduledController|Queue|MessageBatch|ServiceBinding)$/

function globalEdge(node: ts.Node) {
  if (!ts.isIdentifier(node) || !ambient.test(node.text)) return undefined
  if (!ts.isNewExpression(node.parent) && !ts.isTypeReferenceNode(node.parent) && !ts.isExpressionWithTypeArguments(node.parent)) return undefined
  return "Worker global " + node.text
}

export function sourceEdges(file: string): Edge[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
  const edges: Edge[] = []
  function add(pos: number, specifier: string) {
    edges.push({ specifier, line: source.getLineAndCharacterOfPosition(pos).line + 1 })
  }
  for (const ref of source.typeReferenceDirectives) add(ref.pos, ref.fileName)
  for (const ref of source.referencedFiles) {
    add(ref.pos, ref.fileName.startsWith(".") ? ref.fileName : "./" + ref.fileName)
  }
  function visit(node: ts.Node) {
    const edge = moduleEdge(node) ?? loadEdge(node) ?? globalEdge(node)
    if (edge !== undefined) add(node.getStart(source), edge)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return edges
}
