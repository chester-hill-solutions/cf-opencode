import { readFileSync } from "node:fs"
import ts from "typescript"

export interface Edge {
  specifier: string
  line: number
  typeOnly: boolean
}

function moduleName(node: ts.Node | undefined): string {
  if (node && (ts.isAsExpression(node) || ts.isParenthesizedExpression(node))) return moduleName(node.expression)
  if (node && ts.isStringLiteralLike(node)) return node.text
  return "<computed import>"
}

function typeImport(clause: ts.ImportClause | undefined) {
  if (!clause) return false
  if (clause.isTypeOnly) return true
  const named = clause.namedBindings
  return !clause.name && !!named && ts.isNamedImports(named) &&
    named.elements.length > 0 && named.elements.every(element => element.isTypeOnly)
}

function moduleEdge(node: ts.Node) {
  if (ts.isImportDeclaration(node)) {
    return { specifier: moduleName(node.moduleSpecifier), typeOnly: typeImport(node.importClause) }
  }
  if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
    return { specifier: moduleName(node.moduleSpecifier), typeOnly: node.isTypeOnly }
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return { specifier: moduleName(node.argument.literal), typeOnly: true }
  }
  if (ts.isExternalModuleReference(node)) return { specifier: moduleName(node.expression), typeOnly: false }
  return undefined
}

function loadEdge(node: ts.Node) {
  if (!ts.isCallExpression(node)) return undefined
  const loader = node.expression
  if (loader.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(loader) && loader.text === "require")) {
    return { specifier: moduleName(node.arguments[0]), typeOnly: false }
  }
  return undefined
}

// Worker ambient types can enter declarations without any explicit module specifier.
const ambient = /^(?:DurableObject\w*|D1(?:Database|Result|PreparedStatement|DatabaseSession)|R2(?:Bucket|Object\w*|MultipartUpload)|KVNamespace|ExecutionContext|ExportedHandler|Fetcher|ScheduledController|Queue|MessageBatch|ServiceBinding)$/

function globalEdge(node: ts.Node) {
  if (!ts.isIdentifier(node) || !ambient.test(node.text)) return undefined
  if (!ts.isTypeReferenceNode(node.parent) && !ts.isExpressionWithTypeArguments(node.parent)) return undefined
  return { specifier: "Worker global " + node.text, typeOnly: true }
}

export function sourceEdges(file: string): Edge[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
  const edges: Edge[] = []
  function add(pos: number, specifier: string, typeOnly: boolean) {
    edges.push({ specifier, line: source.getLineAndCharacterOfPosition(pos).line + 1, typeOnly })
  }
  for (const ref of source.typeReferenceDirectives) add(ref.pos, ref.fileName, true)
  for (const ref of source.referencedFiles) {
    add(ref.pos, ref.fileName.startsWith(".") ? ref.fileName : "./" + ref.fileName, true)
  }
  function visit(node: ts.Node) {
    const edge = moduleEdge(node) ?? loadEdge(node) ?? globalEdge(node)
    if (edge) add(node.getStart(source), edge.specifier, edge.typeOnly || source.isDeclarationFile)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return edges
}
