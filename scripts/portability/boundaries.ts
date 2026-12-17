import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { isAbsolute, relative, resolve } from "node:path"
import ts from "typescript"
import { sourceEdges } from "./edges"

const entries = {
  worker: ["src/index.ts", "bench/hybrid/harness/worker.ts", "bench/hybrid/storage/worker.js"],
  portable: [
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
  // Mixed adapter until #462 separates the shared Worker contracts.
  admission: ["scripts/standalone-session-admission.ts"] satisfies [string],
}
type Profile = keyof typeof entries
const guidance = {
  worker: "Worker adapter must keep standalone storage in the trusted controller",
  portable: "Portable controller must move Worker bindings behind the Worker adapter",
  guest: "Isolated executor must use a scoped broker instead of host services",
  admission: "Admission adapter must inject Worker services through a portable runtime port; Worker types stay pinned to the existing files",
}

// Only erased edges in the existing admission entry get this exception.
// Never skip a value import, even between the same pair of files.
const conversation = "src/conversation/"
const mixedTypes = new Map([
  ["admissions", "automations.ts"],
  ["message-pipeline", "sessions.ts"],
  ["session-recheck", "jobs.ts"],
  ["turn-retry", "jobs.ts"],
  ["turn-execution", "checkpoints.ts", "control-plane.ts", "workspace-access.ts"],
  ["workspace-check-dispatcher", "checkpoints.ts", "DurableObjectStorage", "R2Bucket"],
  ["workspace-checks", "checkpoints.ts", "DurableObjectStorage", "R2Bucket", "R2Object"],
  ["workspace-github-ci", "DurableObjectStorage"],
  ["workspace-offline-setup-report-store", "DurableObjectStorage"],
  ["workspace-project-setup-report-store", "DurableObjectStorage"],
].map(([file, ...types]) => [
  conversation + file + ".ts",
  new Set(types.map(type => type.endsWith(".ts") ? conversation + type : "Worker global " + type)),
] as const))

const workerOnly = /^(?:Worker global |cloudflare:|@cloudflare\/|agents(?:\/|$)|@chester-hill-solutions\/auth-d1(?:\/|$))/
const controllerOnly = /(?:^|\/)(?:@electric-sql\/pglite[^/]*|pglite|nodefs|(?:bun|node):sqlite|standalone|private-services?|host-credentials?)(?:[-/.]|$)/i
const trusted = /^(?:@chester-hill-solutions\/(?:auth|vault|credential-catalog)|src\/(?:vault|credentials?|settings|tenant|auth|private|env)|runtime\/opencode\/secret-request)(?:[-/.]|$)/

function forbidden(profile: Profile, target: string) {
  if (profile !== "worker" && workerOnly.test(target)) return true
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
  if (forbidden(profile, target)) return { error: guidance[profile] }
  if (specifier.startsWith(".") && !target.endsWith(".json")) return { file: target }
  return {}
}

function checkoutRoot(root: string) {
  return existsSync(root) ? realpathSync(root) : resolve(root)
}

function checkoutFile(root: string, path: string) {
  return existsSync(path) && inside(relative(root, realpathSync(path)))
}

function exceptions(profile: Profile, files: string[], runtimeOnly: boolean) {
  const mixed = profile === "admission" && files.length === 1 && files[0] === entries.admission[0]
  return (file: string, edge: { typeOnly: boolean; specifier: string }, target: string | undefined) => {
    if (edge.typeOnly && runtimeOnly) return true
    if (edge.typeOnly && mixed && target) return mixedTypes.get(file)?.has(target)
    // The storage probe stages these two digest-checked assets separately.
    return profile === "worker" && file === "bench/hybrid/storage/worker.js" &&
      ["./assets/wasm_exec.js", "./assets/stow-runtime.wasm"].includes(edge.specifier)
  }
}

export function scan(root: string, profile: Profile, files = entries[profile], runtimeOnly = false) {
  const skipEdge = exceptions(profile, files, runtimeOnly)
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
      if (skipEdge(file, edge, target)) continue
      const location = profile + " " + file + ":" + edge.line + " -> " + safeSpecifier(edge.specifier)
      const next = dependency(target, profile, edge.specifier)
      if (next.error) errors.push(location + " — " + next.error)
      if (next.file) pending.add(next.file)
    }
  }
  return { errors, count }
}

// Re-run without the mixed adapter exceptions to report the full source
// closure, including declarations. This is not a public API certification.
export function declarationSurface(root: string) {
  return scan(root, "portable", entries.admission)
}

// Emit only files reached through the public declarations. Emitting the entire
// implementation graph would also publish private Worker adapters.
function emitAdmission(root: string, outDir: string) {
  const entry = entries.admission[0]
  const program = ts.createProgram([resolve(root, entry)], {
    ...options, rootDir: root, outDir, declaration: true, emitDeclarationOnly: true,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, strict: true,
    types: ["node", "@cloudflare/workers-types"], lib: ["lib.es2022.d.ts"],
  })
  const pending = new Set([entry])
  for (const file of pending) {
    const source = program.getSourceFile(resolve(root, file))
    if (!source || source.isDeclarationFile) throw new Error("Missing admission source: " + file)
    const result = program.emit(source)
    if (result.emitSkipped || result.diagnostics.length) throw new Error("Admission declaration emit failed: " + file)
    const emitted = resolve(outDir, file.replace(/\.ts$/, ".d.ts"))
    for (const { specifier } of sourceEdges(emitted)) {
      if (!specifier.startsWith(".")) continue
      const target = resolveEdge(root, file, specifier)
      if (inside(target)) pending.add(target)
    }
  }
  return entry.replace(/\.ts$/, ".d.ts")
}

export function admissionDeclarations(root: string) {
  const base = checkoutRoot(root)
  const outDir = mkdtempSync(resolve(base, ".admission-types-"))
  try {
    const entry = emitAdmission(base, outDir)
    const report = scan(outDir, "portable", [entry])
    // A fresh consumer program: standard libraries and explicit imports only.
    const consumer = ts.createProgram([resolve(outDir, entry)], {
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
    console.log(profile + (profile === "admission" ? " (mixed adapter, bounded exceptions)" : "") +
      ": " + count + " files, " + errors.length + " violations")
    for (const message of errors) console.error(message)
    if (errors.length) process.exitCode = 1
  }
  const runtime = scan(process.cwd(), "admission", entries.admission, true)
  if (runtime.errors.length) process.exitCode = 1
  console.log("admission runtime: " + runtime.count + " files, " + runtime.errors.length + " violations")
  const surface = declarationSurface(process.cwd())
  console.log("admission implementation including private types (diagnostic): " + surface.count +
    " files, " + surface.errors.length + " portable violations" +
    (surface.errors.some(error => error.includes(" src/env.ts:")) ? ", including src/env.ts" : ""))
  const declarations = admissionDeclarations(process.cwd())
  console.log("admission public declarations: " + declarations.count + " files, " + declarations.errors.length + " violations")
  for (const error of declarations.errors) console.error(error)
  if (declarations.errors.length) process.exitCode = 1
}
