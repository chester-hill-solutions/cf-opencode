import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve } from "node:path"
import ts from "typescript"
import { sourceEdges } from "./edges"

const entries = {
  worker: ["src/index.ts", "bench/hybrid/harness/worker.ts", "bench/hybrid/storage/worker.js"],
  portable: [
    // The builder names the CLI by path. Fetch imports neither entry.
    "scripts/standalone-install/build.ts", "scripts/standalone-install/cli.ts",
    "scripts/standalone-idle-service.ts", "scripts/standalone-disposable-supervisor.ts",
    "scripts/standalone-fetch.ts",
    "scripts/standalone-workspace-ledger.ts", "scripts/standalone-conversation-storage.ts",
    "src/memory.ts", "src/vault.ts", "scripts/portability/vector/smoke.ts",
    "bench/hybrid/standalone/pglite/probe.ts", "bench/hybrid/standalone/pglite/child.ts",
  ],
  // The runtime loads bundled plugins by path. Each Dockerfile entry is its own root.
  guest: [
    "runtime/opencode/server.ts", "runtime/opencode/startup/server.ts",
    "runtime/opencode/agent-capabilities/server.ts", "runtime/opencode/harness-feedback/server.ts",
    "runtime/opencode/repository-inspection/server.ts", "runtime/opencode/crab-browser/server.ts",
  ],
  admission: ["scripts/standalone-session-admission.ts"] satisfies [string],
}
type Profile = keyof typeof entries
const guidance = {
  worker: "Worker adapter must keep standalone storage in the trusted controller",
  portable: "Portable controller must move Worker bindings behind the Worker adapter",
  guest: "Isolated executor must use a scoped broker instead of host services",
  admission: "Keep Worker bindings out of the admission implementation and declarations",
}

const workerOnly = /^(?:Worker global |(?:cloudflare|workerd):|@cloudflare\/|agents(?:\/|$)|@chester-hill-solutions\/auth-d1(?:\/|$))/
const workerPackages = /^(?:cloudflare|workerd|miniflare|wrangler|@opencode\/sdk\/workerd|@opencode\/ai\/providers\/cloudflare-(?:ai-gateway|workers-ai))(?:\/|$)/
const controllerOnly = /(?:^|\/)(?:@electric-sql\/pglite[^/]*|pglite|nodefs|(?:bun|node):sqlite|standalone|private-services?|host-credentials?)(?:[-/.]|$)/i
const trusted = /^(?:@chester-hill-solutions\/(?:auth|vault|credential-catalog|credential-broker)|src\/(?:vault|credentials?|settings|tenant|auth|private|env)|runtime\/opencode\/secret-request)(?:[-/.]|$)/

function forbidden(profile: Profile, target: string, specifier: string) {
  // Match package names before resolution: ./workerd/local is a checkout path.
  if (profile !== "worker" && (workerOnly.test(target) || workerPackages.test(specifier))) return true
  if ((profile === "guest" || profile === "worker") && controllerOnly.test(target)) return true
  return profile === "guest" && trusted.test(target)
}

const options: ts.CompilerOptions = {
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowJs: true,
  resolveJsonModule: true,
}

// These projects use relative first-party paths. Bare package names are checked
// at the import boundary; package identities and pins are verified by the matrix.
function resolveEdge(root: string, file: string, name: string) {
  if (isAbsolute(name) || /^(?:file:|https?:|data:|#|@\/|<computed import>)/.test(name)) return undefined
  if (!name.startsWith(".")) return name
  const target = ts.resolveModuleName(name, resolve(root, file), options, ts.sys).resolvedModule
  return target && relative(root, realpathSync(target.resolvedFileName))
}

function inside(path: string | undefined): path is string {
  return !!path && !path.startsWith("..") && !isAbsolute(path)
}

function safeSpecifier(name: string) {
  if (name === "<computed import>" || name.startsWith("Worker global ")) return name
  if (isAbsolute(name) || name.includes("://") || name.startsWith("file:")) return "<external path>"
  return /^[\w@./:-]+$/.test(name) ? name : "<unsupported specifier>"
}

function dependency(target: string | undefined, profile: Profile, specifier: string) {
  if (!inside(target)) return { error: "use a resolvable literal in this checkout" }
  if (forbidden(profile, target, specifier)) return { error: guidance[profile] }
  if (specifier.startsWith(".") && !target.endsWith(".json")) return { file: target }
  return {}
}

function checkoutRoot(root: string) {
  return existsSync(root) ? realpathSync(root) : resolve(root)
}

function checkoutFile(root: string, path: string) {
  return existsSync(path) && inside(relative(root, realpathSync(path)))
}

// The backend is a binary leaf, never TypeScript source or an external package.
function bloodAsset(root: string, file: string, specifier: string) {
  if (file !== "src/blood/runtime.ts" || specifier !== "../../blood/backend/aboiteau_backend.wasm") return false
  const binary = resolve(root, dirname(file), specifier)
  return ts.sys.fileExists(binary) && realpathSync(binary) === binary
}

function stagedAsset(profile: Profile, file: string, specifier: string) {
  return profile === "worker" && file === "bench/hybrid/storage/worker.js" &&
    ["./assets/wasm_exec.js", "./assets/stow-runtime.wasm"].includes(specifier)
}

export function scan(root: string, profile: Profile, files = entries[profile]) {
  // Compare against the real root so checkouts under symlinks such as macOS /tmp
  // still resolve their own files as contained.
  const base = checkoutRoot(root)
  const errors: string[] = files.length ? [] : [profile + " has no configured source roots"]
  let count = 0
  const pending = new Set(files)
  for (const file of pending) {
    const absolute = resolve(base, file)
    if (!checkoutFile(base, absolute)) {
      errors.push(profile + " missing or outside checkout: " + file)
      continue
    }
    count++
    for (const edge of sourceEdges(absolute)) {
      const target = resolveEdge(base, file, edge.specifier)
      // The storage probe stages these two digest-checked assets separately.
      if (stagedAsset(profile, file, edge.specifier) || bloodAsset(base, file, edge.specifier)) continue
      const location = profile + " " + file + ":" + edge.line + " -> " + safeSpecifier(edge.specifier)
      const next = dependency(target, profile, edge.specifier)
      if (next.error) errors.push(location + " — " + next.error)
      if (next.file) pending.add(next.file)
    }
  }
  return { errors, count }
}

// Pre-authored declarations are inputs, not TypeScript emit targets. Stage
// them unchanged so both the edge scan and isolated consumer check them.
function stageDeclaration(program: ts.Program, source: ts.SourceFile, outDir: string, file: string) {
  if (source.isDeclarationFile) {
    const target = resolve(outDir, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source.fileName, target)
    return target
  }
  const result = program.emit(source)
  if (result.emitSkipped || result.diagnostics.length) throw new Error("Admission declaration emit failed: " + file)
  return resolve(outDir, file.replace(/\.ts$/, ".d.ts"))
}

// Emit only files reached through the public declarations. Emitting the entire
// implementation graph would also publish private Worker adapters.
function emitPublic(root: string, outDir: string, roots: string[]) {
  const program = ts.createProgram(roots.map(entry => resolve(root, entry)), {
    ...options, rootDir: root, outDir, declaration: true, emitDeclarationOnly: true,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, strict: true,
    types: ["bun"],
  })
  const pending = new Set(roots)
  for (const file of pending) {
    const source = program.getSourceFile(resolve(root, file))
    if (!source || !inside(file) || !checkoutFile(root, source.fileName)) throw new Error("Missing admission source: " + file)
    const emitted = stageDeclaration(program, source, outDir, file)
    for (const { specifier } of sourceEdges(emitted)) {
      if (!specifier.startsWith(".")) continue
      const target = resolveEdge(root, file, specifier)
      if (inside(target)) pending.add(target)
    }
  }
  return roots.map(entry => entry.replace(/\.ts$/, ".d.ts"))
}

export function admissionDeclarations(root: string, roots: string[] = entries.admission) {
  const base = checkoutRoot(root)
  const outDir = mkdtempSync(resolve(base, ".admission-types-"))
  try {
    const emitted = emitPublic(base, outDir, roots)
    const report = scan(outDir, "portable", emitted)
    // A fresh consumer program: standard libraries and explicit imports only.
    const consumer = ts.createProgram(emitted.map(entry => resolve(outDir, entry)), {
      moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022, strict: true, types: [], noEmit: true, skipLibCheck: false,
    })
    for (const file of consumer.getSourceFiles()) {
      if (file.fileName.includes("/@cloudflare/workers-types/")) report.errors.push("Worker types loaded by admission consumer")
    }
    for (const diagnostic of ts.getPreEmitDiagnostics(consumer)) {
      const file = diagnostic.file ? relative(outDir, diagnostic.file.fileName) : "consumer"
      report.errors.push("admission " + file + " TS" + diagnostic.code + ": " +
        ts.flattenDiagnosticMessageText(diagnostic.messageText, " ").replaceAll(base, "."))
    }
    return report
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  for (const profile of Object.keys(entries) as Profile[]) {
    const { errors, count } = scan(process.cwd(), profile)
    console.log(profile + ": " + count + " files, " + errors.length + " violations")
    for (const message of errors) console.error(message)
    if (errors.length) process.exitCode = 1
  }
  const declarations = admissionDeclarations(process.cwd(), [...entries.admission, "scripts/standalone-fetch.ts"])
  console.log("Fetch and admission public declarations: " + declarations.count + " files, " + declarations.errors.length + " violations")
  for (const error of declarations.errors) console.error(error)
  if (declarations.errors.length) process.exitCode = 1
}
