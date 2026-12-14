import { existsSync, realpathSync } from "node:fs"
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
  // Admission still references Worker types through shared request contracts.
  // Check its executable dependencies without qualifying it as a portable type surface.
  admission: ["scripts/standalone-session-admission.ts"],
}
type Profile = keyof typeof entries
const guidance = {
  worker: "Worker adapter must keep standalone storage in the trusted controller",
  portable: "Portable controller must move Worker bindings behind the Worker adapter",
  guest: "Isolated executor must use a scoped broker instead of host services",
  admission: "Admission adapter must inject Worker services through a portable runtime port",
}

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

function checkoutFile(root: string, path: string) {
  return existsSync(path) && inside(relative(root, realpathSync(path)))
}

// Only these two package assets are staged by the storage probe and digest-checked separately.
function skipEdge(profile: Profile, file: string, edge: { typeOnly: boolean; specifier: string }) {
  if (profile === "admission" && edge.typeOnly) return true
  return profile === "worker" && file === "bench/hybrid/storage/worker.js" &&
    ["./assets/wasm_exec.js", "./assets/stow-runtime.wasm"].includes(edge.specifier)
}

export function scan(root: string, profile: Profile, files = entries[profile]) {
  // Compare against the real root so checkouts under symlinks such as macOS /tmp
  // still resolve their own files as contained.
  const base = existsSync(root) ? realpathSync(root) : resolve(root)
  const errors: string[] = files.length ? [] : [profile + " has no configured source roots"]
  const visited = new Set<string>()
  const pending = new Set(files)
  for (const file of pending) {
    const absolute = resolve(base, file)
    if (!checkoutFile(base, absolute)) {
      errors.push(profile + " missing or outside checkout: " + file)
      continue
    }
    visited.add(file)
    for (const edge of sourceEdges(absolute)) {
      if (skipEdge(profile, file, edge)) continue
      const target = resolveEdge(base, file, edge.specifier)
      const location = profile + " " + file + ":" + edge.line + " -> " + safeSpecifier(edge.specifier)
      const next = dependency(target, profile, edge.specifier)
      if (next.error) errors.push(location + " — " + next.error)
      if (next.file) pending.add(next.file)
    }
  }
  return { errors, count: visited.size }
}

if (import.meta.main) {
  for (const profile of Object.keys(entries) as Profile[]) {
    const { errors, count } = scan(process.cwd(), profile)
    console.log(profile + (profile === "admission" ? " (runtime only, Worker types remain)" : "") +
      ": " + count + " files, " + errors.length + " violations")
    for (const message of errors) console.error(message)
    if (errors.length) process.exitCode = 1
  }
}
