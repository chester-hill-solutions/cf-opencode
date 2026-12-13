// Run from the repository root. Use the installed TypeScript compiler so aliases,
// type-only imports and JSX references are resolved as they are in the app.
import ts from "typescript"
import { readFileSync, writeFileSync, readdirSync } from "node:fs"
import { relative, resolve } from "node:path"
import { execFileSync } from "node:child_process"

const root = "packages/ui/src/"
const catalog = JSON.parse(readFileSync("packages/ui/.chs-ui.json", "utf8"))
const pkg = JSON.parse(readFileSync("packages/ui/package.json", "utf8"))
const tsconfig = ts.readConfigFile("tsconfig.ui.json", ts.sys.readFile)
const options = ts.parseJsonConfigFileContent(tsconfig.config, ts.sys, process.cwd())
const tracked = execFileSync("git", ["ls-files", "test", "tests", "scripts"], { encoding: "utf8" }).split("\n")
const extra = tracked.filter(p => /\.tsx?$/.test(p) && /@aboiteau\/ui|packages\/ui\/src/.test(readFileSync(p, "utf8")))
// Shared node_modules symlinks in a second worktree can resolve the package
// to a different checkout. Always inspect this checkout's public entry.
const program = ts.createProgram([...options.fileNames, ...extra], {
  ...options.options,
  paths: { ...options.options.paths, [pkg.name]: [resolve(root, "index.ts")] },
})
const checker = program.getTypeChecker()
const path = file => relative(process.cwd(), file.fileName).split("\\").join("/")
const file = name => {
  const found = program.getSourceFile(resolve(name))
  if (!found) throw new Error("Missing " + name)
  return found
}
const resolveAlias = sym => sym?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym
const symbol = node => resolveAlias(checker.getSymbolAtLocation(node))
const modules = program.getSourceFiles().filter(f => /^(web\/|packages\/ui\/src\/)/.test(path(f)) || extra.includes(path(f)))
const exportsOf = f => checker.getExportsOfModule(checker.getSymbolAtLocation(f))
const sources = modules.filter(f => path(f).startsWith(root) && !path(f).endsWith("/index.ts"))
const entry = file(root + "index.ts")
const api = []
let group = "Brand and status"
for (const decl of entry.statements) {
  if (!ts.isExportDeclaration(decl)) continue
  if (!decl.exportClause || !ts.isNamedExports(decl.exportClause) || !decl.moduleSpecifier) throw new Error("Review new export form")
  group = decl.getFullText().match(/\/\/ ([^\n]+)/)?.[1] ?? group
  const source = symbol(decl.moduleSpecifier).declarations[0]
  for (const spec of decl.exportClause.elements) {
    const name = spec.name.text
    const key = symbol(spec.name)
    if (!key || key.name === "unknown") throw new Error("Unresolved export " + name)
    const kind = spec.isTypeOnly || decl.isTypeOnly || !(key.flags & ts.SymbolFlags.Value)
      ? "type" : /^[A-Z]/.test(name) && !/^[A-Z_]+$/.test(name) ? "component" : "utility"
    api.push({ name, source, key, kind, group, original: spec.propertyName?.text ?? name })
  }
}
if (api.length !== exportsOf(entry).length) throw new Error("Unclassified public export")
const vendored = readdirSync(root + "components/ui").filter(p => p.endsWith(".tsx")).map(p => p.slice(0, -4))
if (vendored.sort().join() !== [...catalog.components].sort().join()) throw new Error("CHS manifest differs from source")

// A reference belongs to its top-level declaration, including JSX passed through
// a variable, prop, helper or callback. Reachability then follows those edges.
const graph = new Map()
const unresolved = []
function reference(child) {
  const sym = ts.isShorthandPropertyAssignment(child.parent)
    ? checker.getShorthandAssignmentValueSymbol(child.parent) : checker.getSymbolAtLocation(child)
  // An external primitive may also be re-exported by the kit. A direct
  // React Aria Collection import does not exercise ComboboxCollection.
  const spec = sym?.declarations?.find(ts.isImportSpecifier)
  const mod = spec?.parent.parent.parent.moduleSpecifier.text
  if (mod && mod !== pkg.name && !mod.startsWith(".")) return
  return resolveAlias(sym)
}
function collect(owner, node) {
  const edges = new Set()
  graph.set(owner, { edges, source: node.getSourceFile(), node })
  function visit(child) {
    if (ts.isTypeNode(child) || ts.isImportDeclaration(child) || ts.isExportDeclaration(child)) return
    if (ts.isIdentifier(child) || ts.isStringLiteral(child) && ts.isElementAccessExpression(child.parent)) {
      const ref = reference(child)
      if (ref && ref !== owner) edges.add(ref)
    }
    if (ts.isElementAccessExpression(child) && !ts.isStringLiteral(child.argumentExpression) &&
      symbol(child.expression)?.declarations?.includes(entry)) unresolved.push(path(node.getSourceFile()))
    ts.forEachChild(child, visit)
  }
  visit(node)
}
for (const f of modules) {
  for (const stmt of f.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) collect(symbol(d.name) ?? d, d)
    } else if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) {
      collect(stmt.name ? symbol(stmt.name) : stmt, stmt)
    } else if (ts.isExpressionStatement(stmt) || ts.isIfStatement(stmt) || ts.isExportAssignment(stmt)) collect(stmt, stmt)
  }
}
if (unresolved.length) throw new Error("Review computed UI lookup in " + unresolved.join())
const nodes = [...graph.keys()]
const reach = new Set()
function follow(key, seen) {
  if (!graph.has(key) || seen.has(key)) return
  seen.add(key)
  for (const next of graph.get(key).edges) follow(next, seen)
}
// Fail loudly when the build table grows instead of silently marking a new
// entry's components as unseen. Work and Chat intentionally share an entry.
const build = file("scripts/build-ui.ts")
const pages = build.statements.filter(ts.isVariableStatement).flatMap(stmt => [...stmt.declarationList.declarations])
  .find(d => d.name.getText(build) === "pages")?.initializer
if (!pages || !ts.isArrayLiteralExpression(pages)) throw new Error("Review the UI build entry table")
const appEntries = new Set(pages.elements.map(page => {
  const entry = page.properties.find(p => p.name?.getText(build) === "entry")?.initializer
  if (!entry || !ts.isStringLiteral(entry)) throw new Error("Review dynamic build entry")
  const source = modules.find(f => path(f).replace(/\.tsx?$/, "") === "web/" + entry.text)
  if (!source) throw new Error("Unknown build entry " + entry.text)
  return path(source)
}))
if (!appEntries.delete("web/ui-kit.tsx")) throw new Error("Review gallery entry")
const gallery = new Set(), tests = new Set()
for (const key of nodes) {
  const { source, node } = graph.get(key)
  const p = path(source)
  if (p === "web/home.tsx" && key.name === "MarketingPage") follow(key, reach)
  if (/^tests?\//.test(p)) follow(key, tests)
  if (!(ts.isExpressionStatement(node) || ts.isIfStatement(node))) continue
  if (appEntries.has(p)) follow(key, reach)
  if (p === "web/ui-kit.tsx") follow(key, gallery)
}
function refs(key, seen, prefix) {
  return [...seen].filter(owner => {
    const row = graph.get(owner)
    return path(row.source).startsWith(prefix) && row.edges.has(key)
  })
}
for (const item of api) {
  item.direct = refs(item.key, reach, "web/")
  item.via = refs(item.key, reach, root)
  item.gallery = refs(item.key, gallery, "web/").length + refs(item.key, gallery, root).length > 0
  item.test = refs(item.key, tests, "test").length > 0
  item.state = item.direct.length ? "Direct" : item.via.length ? "Composed" : item.gallery ? "Gallery" : item.test ? "Tests" : "Unseen"
}
const components = api.filter(a => a.kind === "component")
const files = new Set(sources.filter(f => path(f).endsWith(".tsx")))
const states = ["Direct", "Composed", "Gallery", "Tests", "Unseen"]
const familyState = f => states.find(s => components.some(c => c.source === f && c.state === s))
const code = text => "\x60" + text + "\x60"
const out = []
const print = (...rows) => out.push(...rows)
const link = (f, label = path(f)) => `[${label}](../../${path(f)})`
const list = group => group.length ? group.map(code).join(", ") : "–"
const componentNames = all => list(all.map(a => a.name))
const familyName = f => path(f).split("/").at(-1).replace(/\.tsx?$/, "")
const id = f => path(f).replace(root, "")
const local = f => !id(f).startsWith("components/ui/")
const nonPublic = f => exportsOf(f).filter(a => !api.some(i => i.source === f && i.key === resolveAlias(a)))
const families = [...files]
const via = components.filter(c => c.state === "Composed")
const typeCount = api.filter(i => i.kind === "type").length
const helpers = api.filter(i => i.kind === "utility")
const product = components.filter(i => i.direct.length || i.via.length)
const demos = components.filter(c => c.gallery)
if (!product.length || !demos.length) throw new Error("Review unresolved product or gallery roots")
const seen = new Set(product.map(i => i.source))
const sorted = items => [...items].sort((a, b) => path(a).localeCompare(path(b), "en"))
const allFamilies = new Set(components.map(i => i.source))
if (allFamilies.size !== files.size) throw new Error("Review a family without a public component")
const namedView = k => {
  const { node } = graph.get(k)
  if (!/^[A-Z][a-z]/.test(k.name) || k.name.endsWith("Context")) return false
  return ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node) && node.initializer &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
}
function views(f, selected) {
  return [...selected].filter(k => graph.get(k).source === f && namedView(k))
}

print("# Component reference", "", "[Decisions by surface](component-audit.md) · [Public API](#public-components) · [Compositions](#product-compositions) · [Supporting API](#supporting-api) · [Private names](#private-names)", "",
  `Generated from ${link(entry, pkg.name)} ${pkg.version} and the [CHS manifest](../../packages/ui/.chs-ui.json) ${catalog.version}. Regenerate with ${code("node scripts/inventory-ui.mjs --write")} or compare with ${code("node scripts/inventory-ui.mjs --check")} from the repository root after installing the locked dependencies.`, "",
  `**${files.size} component files** include ${catalog.components.length} vendored modules and ${families.filter(local).length} local modules. The public JavaScript entry exposes ${components.length} component names and ${helpers.length} hooks, variants and other values. TypeScript adds ${typeCount} named types, for ${api.length} named exports in total. The only other package entry is [theme.css](../../packages/ui/src/styles/aboiteau.css).`, "",
  "| Highest observed use | Component files | Component names |", "| --- | ---: | ---: |")
for (const state of states) print(`| ${state} | ${families.filter(f => familyState(f) === state).length} | ${components.filter(c => c.state === state).length} |`)
print("", `Product code reaches **${product.length} names across ${seen.size} files**. The [gallery](../../web/ui-kit.tsx) reaches ${demos.length} names including ${product.filter(c => c.gallery).length} also in product code. Coverage here means a reachable value reference. A conditional child may never appear in a particular session.`, "",
  `Product components with no gallery reference — ${componentNames(product.filter(c => !c.gallery))}.`, "",
  "## Public components", "",
  "A family is one TSX source file. Each named export, including triggers, providers and other parts, appears once in the first matching column. Direct means a referenced value in reachable product web code. Composed means reachable inside the package only. Gallery and Tests exclude prior columns. Unseen means no such reference was found. File totals use the highest status of any public component in each file.", "",
  "Links open the component implementation and prop definitions. Local files are marked ★. Shared brand assets and helpers appear under [Supporting API](#supporting-api).", "")
for (const group of new Set(api.map(i => i.group))) {
  print("### " + group, "", "| File | Direct | Composed | Gallery | Tests | Unseen |", "| --- | --- | --- | --- | --- | --- |")
  for (const f of new Set(components.filter(i => i.group === group).map(i => i.source))) {
    const cols = states.map(state => componentNames(components.filter(c => c.source === f && c.state === state)))
    print(`| ${link(f, familyName(f))}${local(f) ? " ★" : ""} | ${cols.join(" | ")} |`)
  }
  print("")
}
print("## Product compositions", "",
  "A shared wrapper is counted where it is defined. Work and Chat share a bundle. Source locations identify the implementation that references a kit component, without assigning it to every route that imports that file.", "",
  "| Indirect component | Kit caller |", "| --- | --- |")
for (const c of via) print(`| ${code(c.name)} | ${c.via.map(k => link(graph.get(k).source, k.name)).join(", ")} |`)
print("", "### Product source map", "",
  "These named top-level views include internal React compositions. A dash in the last column means a file composes other views or native elements without directly referencing a public kit component.", "",
  "| Source | Reachable views | Direct kit references |", "| --- | --- | --- |")
for (const f of sorted(modules.filter(f => path(f).startsWith("web/")))) {
  const direct = components.filter(i => i.direct.some(k => graph.get(k).source === f))
  const view = views(f, reach)
  if (direct.length || view.length) print(`| ${link(f, path(f).slice(4))} | ${componentNames(view)} | ${componentNames(direct)} |`)
}
print("", "## Supporting API", "",
  "These exports are separate from the count of components. An arrow shows the local name followed by the public alias.", "",
  "| Module | Runtime helpers and data | Types |", "| --- | --- | --- |")
for (const f of sorted(sources)) {
  const values = helpers.filter(i => i.source === f)
  const types = api.filter(i => i.source === f && i.kind === "type")
  if (!values.length && !types.length) continue
  const labels = types.map(i => i.name === i.original ? i.name : i.original + " → " + i.name)
  print(`| ${link(f, id(f))} | ${componentNames(values)} | ${list(labels)} |`)
}
print("", "## Private names", "",
  "Source exports missing from the public entry and private named render functions stay inside the implementation. Context objects and nested callbacks are excluded. These names are unavailable via the package API.", "",
  "| Module | Source-only exports | Internal views |", "| --- | --- | --- |")
for (const f of sorted(sources)) {
  const hidden = nonPublic(f)
  const privateViews = views(f, nodes).filter(k => !exportsOf(f).some(a => resolveAlias(a) === k))
  if (hidden.length || privateViews.length) print(`| ${link(f, id(f))} | ${componentNames(hidden)} | ${componentNames(privateViews)} |`)
}
print("", "## How to read this scan", "",
  "The TypeScript compiler follows symbol references from the [browser entries](../../scripts/build-ui.ts) and the server-rendered marketing page through functions, variables, JSX props, callbacks and package compositions. Type positions, imports alone, and identically named local functions do not count. Direct test imports are checked separately. Test renders of a product wrapper count under the wrapper’s product code. Build-only assets, server HTML, browser screenshots and string literals are outside the React counts.", "",
  "This is static reachability. Revisit the roots when adding a surface, dynamic module loader or computed component registry. A gallery reference can be an internal child of a demo. No row certifies rendering, accessibility, bundle size or backend support.", "")
const output = "docs/design/component-inventory.md"
const content = out.join("\n")
if (process.argv[2] === "--write") writeFileSync(output, content)
else if (process.argv[2] === "--check") {
  if (readFileSync(output, "utf8") !== content) throw new Error("Run node scripts/inventory-ui.mjs --write and review the changes")
} else process.stdout.write(content)
