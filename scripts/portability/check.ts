import { basename, resolve } from "node:path"
import { graphs, verifyGraph, verifyMatrix, type Graph } from "./packages"

const args = process.argv.slice(2)
if (args.length > 1 || (args.length === 1 && args[0] !== "--install")) {
  const help = args.length === 1 && args[0] === "--help"
  console.log("Usage: bun --no-install scripts/portability/check.ts [--install]\n--install prepares four auxiliary graphs from frozen locks before verification.")
  process.exit(help ? 0 : 2)
}

const vector = "scripts/portability/vector"

function run(args: string[], cwd = ".", install = false) {
  const options = install ? {} : { env: { PATH: process.env.PATH } }
  const result = Bun.spawnSync([process.execPath, ...args], { cwd, ...options, stdout: "inherit", stderr: "pipe" })
  if (!result.success) {
    const message = result.stderr.toString().replaceAll(process.cwd(), ".")
    throw new Error(install ? "Frozen install failed. Check npm availability and the lockfile." : message)
  }
}

// Resolve the same two local Stow assets that run-local.sh stages for workerd.
const stow: Bun.BunPlugin = {
  name: "stow-assets",
  setup(builder) {
    builder.onResolve({ filter: /^\.\/assets\/(wasm_exec\.js|stow-runtime\.wasm)$/ }, ({ path }) => ({
      path: resolve("bench/hybrid/storage/node_modules/@chester-hill-solutions/stow-s3/dist", basename(path)),
    }))
  },
}

async function bundle({ policy, entry }: Graph) {
  const worker = policy === "worker"
  const guestExternals = policy === "guest" ? ["@anthropic-ai/claude-agent-sdk"] : []
  const result = await Bun.build({
    entrypoints: [entry], target: "bun", throw: false,
    conditions: worker ? ["workerd"] : [],
    external: worker ? ["cloudflare:*", "workerd:*"] : guestExternals,
    plugins: entry === "bench/hybrid/storage/worker.js" ? [stow] : [],
  })
  if (!result.success) {
    const error = result.logs.find(log => log.level === "error")
    throw new Error(`${entry} failed to bundle. Check adapter imports. ${error?.message.replaceAll(process.cwd(), ".")}`)
  }
}

try {
  verifyMatrix(graphs)
} catch (error) {
  console.error(error instanceof Error ? error.message : "Invalid matrix")
  process.exit(1)
}
let failed = false
for (const graph of graphs) {
  const label = `[${graph.policy} · ${graph.owner} · ${graph.root}]`
  try {
    if (args.includes("--install") && ![".", "runtime/opencode"].includes(graph.root)) {
      run(["install", "--frozen-lockfile", "--ignore-scripts", "--registry", "https://registry.npmjs.org"], graph.root, true)
    }
    verifyGraph(graph)
    await bundle(graph)
    if (graph.root === vector) run(["--no-env-file", "--no-install", graph.entry])
    console.log(`${label} pins and bundle passed${graph.root === vector ? ", offline vector query passed" : ""}`)
  } catch (error) {
    console.error(label, error instanceof Error ? error.message : "Unexpected package verification error")
    failed = true
  }
}
try {
  run(["--no-env-file", "--no-install", "scripts/portability/boundaries.ts"])
  run(["--no-env-file", "--no-install", "scripts/standalone-fetch.ts"])
} catch (error) {
  console.error(error instanceof Error ? error.message : "Boundary verification failed")
  failed = true
}
if (failed) process.exitCode = 1
