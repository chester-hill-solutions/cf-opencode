import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import ts from "typescript"
import { admissionDeclarations, scan } from "../scripts/portability/boundaries"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "portability-"))
  roots.push(root)
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  return root
}

test("a transitive, dynamic Worker import fails even through a JS specifier and a cycle", () => {
  const root = fixture({
    "main.ts": "export * from './api.js'",
    "api.ts": "import './main'\nexport const load = () => import('cloudflare:workers' as string)",
  })
  const portable = scan(root, "portable", ["main.ts"])
  expect(portable.count).toBe(2)
  expect(portable.errors).toHaveLength(1)
  expect(portable.errors[0]).toContain("portable api.ts:2 -> cloudflare:workers")
  expect(portable.errors[0]).not.toContain(root)
  expect(scan(root, "worker", ["main.ts"]).errors).toEqual([])
})

test("generated declarations, type imports, ambient names and triple-slash references count", () => {
  const root = fixture({
    "main.ts": "export type { Context } from './api.generated'",
    "api.generated.d.ts": [
      '/// <reference types="@cloudflare/workers-types" />',
      "export type Context = { db: D1Database, queue: import('agents/lifecycle').Agent }",
      "export * from '@chester-hill-solutions/auth-d1/schema'",
    ].join("\n"),
  })
  const errors = scan(root, "portable", ["main.ts"]).errors
  for (const name of ["@cloudflare/workers-types", "D1Database", "agents/lifecycle", "auth-d1/schema"]) {
    expect(errors.some(error => error.includes("api.generated.d.ts") && error.includes(name))).toBe(true)
  }
  expect(scan(root, "admission", ["main.ts"]).errors).toHaveLength(errors.length)
})

test("declaration emit cannot silently expose a Worker binding", () => {
  const declaration = ts.transpileDeclaration("export function setup(db: DurableObjectStorage): void {}", {
    compilerOptions: { declaration: true, emitDeclarationOnly: true }, fileName: "adapter.ts",
  })
  const root = fixture({ "adapter.d.ts": declaration.outputText })
  expect(scan(root, "portable", ["adapter.d.ts"]).errors[0]).toContain("Worker global DurableObjectStorage")
})

test("guest and Worker reject controller storage, only the trusted host may open PGlite", () => {
  const root = fixture({
    "main.ts": "import './database'",
    "database.ts": "import '@electric-sql/pglite'\nrequire('@electric-sql/pglite/nodefs')",
    "irrelevant.test.ts": "import 'agents/lifecycle'",
  })
  for (const profile of ["guest", "worker"] as const) {
    const { errors } = scan(root, profile, ["main.ts"])
    expect(errors).toHaveLength(2)
    expect(errors[1]).toContain("@electric-sql/pglite/nodefs")
  }
  expect(scan(root, "portable", ["main.ts"]).errors).toEqual([])
})

test("Worker modules stay in the Worker adapter, including type and dynamic imports", () => {
  const blocked = [
    "workerd", "workerd:runtime", "workerd/lib/main.js", "cloudflare", "cloudflare:workers",
    "cloudflare/resources", "miniflare", "wrangler", "@opencode/sdk/workerd", "@opencode/sdk/workerd/effect",
    "@opencode/ai/providers/cloudflare-ai-gateway", "@opencode/ai/providers/cloudflare-workers-ai/images",
  ]
  const root = fixture({
    "main.ts": "export * from './bridge'",
    "bridge.ts": blocked.map(name => `import '${name}'`).join("\n") +
      "\nexport type Host = import('workerd:rpc').Host\nimport('@cloudflare/containers')",
    "allowed.ts": [
      "import 'workerdish'", "import 'cloudflareish'", "import 'miniflare-like'",
      "import 'wrangler-tools'", "import '@opencode/sdk/client'", "import '@opencode/ai/providers/openai-compatible'",
      "import './workerd/local'",
    ].join("\n"),
    "workerd/local.ts": "export const value = true",
  })
  for (const profile of ["portable", "guest", "admission"] as const) {
    const { errors } = scan(root, profile, ["main.ts"])
    const names = [...blocked, "workerd:rpc", "@cloudflare/containers"]
    expect(errors).toHaveLength(names.length)
    for (const name of names) expect(errors.some(error => error.includes(` -> ${name} —`))).toBe(true)
    expect(scan(root, profile, ["allowed.ts"])).toEqual({ count: 2, errors: [] })
  }
  expect(scan(root, "worker", ["main.ts"])).toEqual({ count: 2, errors: [] })
})

test("portable scans include separately launched install and service graphs", () => {
  const entries = [
    "scripts/standalone-install/build.ts", "scripts/standalone-install/cli.ts",
    "scripts/standalone-idle-service.ts", "scripts/standalone-disposable-supervisor.ts",
  ]
  const root = fixture(Object.fromEntries(entries.map(path => [path, "import 'workerd:runtime'"])))
  const { errors } = scan(root, "portable")
  for (const path of entries) {
    expect(errors.some(error => error.startsWith(`portable ${path}:1 -> workerd:runtime `))).toBe(true)
  }
})

test("guest code cannot reach a trusted credential module via a re-export", () => {
  const root = fixture({
    "app/main.ts": "export * from '../src/vault'",
    "src/vault.ts": "export const name = 'fixture'",
  })
  expect(scan(root, "guest", ["app/main.ts"]).errors[0]).toContain("scoped broker")
  expect(scan(root, "worker", ["app/main.ts"]).errors).toEqual([])
})

test("private services and host credentials stay outside Worker and guest graphs", () => {
  const root = fixture({
    "main.ts": "export * from './private-services/internal'\nimport './host-credentials'",
    "private-services/internal.ts": "export const name = 'fixture'",
    "host-credentials.ts": "export const name = 'fixture'",
  })
  for (const profile of ["guest", "worker"] as const) {
    const { errors } = scan(root, profile, ["main.ts"])
    expect(errors[0]).toContain("private-services/internal")
    expect(errors[1]).toContain("host-credentials")
  }
})

test("standalone host ledger and direct database drivers cannot enter either deployed graph", () => {
  const root = fixture({
    "main.ts": "import './scripts/standalone-workspace-ledger'\nimport 'bun:sqlite'\nimport 'node:sqlite'",
    "scripts/standalone-workspace-ledger.ts": "export const name = 'fixture'",
  })
  for (const profile of ["guest", "worker"] as const) {
    expect(scan(root, profile, ["main.ts"]).errors).toHaveLength(3)
  }
  expect(scan(root, "portable", ["main.ts"]).errors).toEqual([])
})

test("a symlinked fixture root does not reject its own files", () => {
  const root = fixture({ "main.ts": "export * from './api'\n", "api.ts": "export const name = 'fixture'" })
  const link = root + "-link"
  symlinkSync(root, link)
  roots.push(link)
  expect(scan(link, "portable", ["main.ts"])).toEqual({ errors: [], count: 2 })
})

test("empty coverage, unresolvable files and computed loaders fail closed", () => {
  const root = fixture({ "entry.ts": "const load = (m: string) => import(m)\nimport './absent'\nimport '#host'\nimport '@/private'" })
  expect(scan(root, "portable", []).errors).toHaveLength(1)
  expect(scan(root, "portable", ["missing.ts"]).errors).toHaveLength(1)
  expect(scan(root, "portable", ["entry.ts"]).errors).toHaveLength(4)
})

test("admission rejects private Worker types even in formerly pinned files", () => {
  const pinned = "src/conversation/workspace-checks.ts"
  const entry = "scripts/standalone-session-admission.ts"
  const allowed = fixture({
    [entry]: "import '../src/conversation/workspace-checks'",
    [pinned]: "export type Check = { db: DurableObjectStorage }",
  })
  expect(scan(allowed, "admission").errors[0]).toContain("DurableObjectStorage")
  expect(scan(allowed, "admission", [pinned]).errors[0]).toContain("DurableObjectStorage")
  expect(scan(allowed, "portable", [entry]).errors[0]).toContain("DurableObjectStorage")

  const added = fixture({
    [entry]: "import type { Store } from '../src/new-store'\nimport type { Agent } from 'agents/lifecycle'\nimport type { Worker } from 'cloudflare:workers'",
    "src/new-store.ts": "export type Store = { db: DurableObjectStorage }\nexport const name = 'fixture'",
  })
  const errors = scan(added, "admission").errors
  expect(errors).toHaveLength(3)
  expect(errors.some(error => error.includes("new-store.ts") && error.includes("Worker global DurableObjectStorage"))).toBe(true)
  expect(errors.some(error => error.includes("agents/lifecycle"))).toBe(true)
  expect(errors.some(error => error.includes("cloudflare:workers"))).toBe(true)
})

test("public admission types cannot re-export a Worker binding through a private implementation edge", () => {
  const root = fixture({
    "scripts/standalone-session-admission.ts": "export type { Binding } from '../src/conversation/workspace-checks'",
    "src/conversation/workspace-checks.ts": "export type { Binding } from './checkpoints'",
    "src/conversation/checkpoints.ts": "export type { Binding } from './contract.mjs'",
    "src/conversation/contract.d.mts": "export type Binding = DurableObjectStorage",
  })
  expect(scan(root, "admission").errors[0]).toContain("DurableObjectStorage")
  const errors = admissionDeclarations(root).errors.join("\n")
  expect(errors).toContain("Worker global DurableObjectStorage")
  expect(errors).toContain("Cannot find name 'DurableObjectStorage'")
}, 30_000)

test("erased and runtime edges both reject host bindings", () => {
  const entry = "scripts/standalone-session-admission.ts"
  const source = "src/conversation/workspace-checks.ts"
  const root = fixture({
    [entry]: "import '../src/conversation/workspace-checks'",
    [source]: "export type { Check } from './checkpoints'",
    "src/conversation/checkpoints.ts": "import 'cloudflare:workers'",
  })
  expect(scan(root, "admission").errors[0]).toContain("cloudflare:workers")
  writeFileSync(join(root, source), "import './checkpoints'\nexport type Added = D1Database")
  const errors = scan(root, "admission").errors
  expect(errors).toHaveLength(2)
  expect(errors.join(" ")).toContain("cloudflare:workers")
  expect(errors.join(" ")).toContain("D1Database")
})

test("only the storage Worker can reference the two verified staged assets", () => {
  const file = "bench/hybrid/storage/worker.js"
  const imports = "import './assets/wasm_exec.js'\nimport './assets/stow-runtime.wasm'"
  const root = fixture({ [file]: imports + "\nimport './assets/other.js'", "main.js": imports })
  const errors = scan(root, "worker", [file]).errors
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain("./assets/other.js")
  expect(scan(root, "worker", ["main.js"]).errors).toHaveLength(2)
})

test("only the Blood runtime may import its checked-in binary leaf", () => {
  const file = "src/blood/runtime.ts"
  const asset = "blood/backend/aboiteau_backend.wasm"
  const source = "import wasm from '../../" + asset + "'"
  const root = fixture({ [file]: source, "src/blood/other.ts": source })
  expect(scan(root, "portable", [file]).errors).toHaveLength(1)
  mkdirSync(dirname(join(root, asset)), { recursive: true })
  symlinkSync(join(root, file), join(root, asset))
  expect(scan(root, "portable", [file]).errors).toHaveLength(1)
  rmSync(join(root, asset))
  writeFileSync(join(root, asset), "")
  expect(scan(root, "portable", [file]).errors).toEqual([])
  expect(scan(root, "portable", ["src/blood/other.ts"]).errors).toHaveLength(1)
})
