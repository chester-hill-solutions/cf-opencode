import { readFile } from "node:fs/promises"
import { builtinModules } from "node:module"
import { resolve } from "node:path"
import { build, type BuildOptions } from "esbuild"

const wasmPath = "blood/backend/aboiteau_backend.wasm"
const root = resolve(import.meta.dirname, "../..")

/** Use the same Miniflare limits in disposable Workers and the Worker suite. */
export async function localRateLimits() {
  const { ratelimits } = Bun.JSONC.parse(await readFile(resolve(root, "wrangler.test.jsonc"), "utf8")) as {
    ratelimits: { name: string; namespace_id: string; simple: { limit: number; period: 10 | 60 } }[]
  }
  return Object.fromEntries(ratelimits.map(({ name, ...binding }) => [name, binding]))
}

/** Let workerd compile the binary, as it does for the deployed Worker. */
export async function workerModules(options: BuildOptions = { entryPoints: ["src/index.ts"] }) {
  const result = await build({
    absWorkingDir: root, platform: "neutral", target: "es2022",
    external: ["cloudflare:*", "node:*", ...builtinModules],
    mainFields: ["browser", "module", "main"], conditions: ["workerd", "worker", "browser"],
    logLevel: "silent", ...options, bundle: true, format: "esm", write: false,
    plugins: [{ name: "blood", setup(builder) {
      builder.onResolve({ filter: /aboiteau_backend\.wasm$/ }, (args) => {
        if (resolve(args.resolveDir, args.path) === resolve(root, wasmPath)) {
          return { path: "./" + wasmPath, external: true }
        }
      })
    } }],
  })
  const [script] = result.outputFiles
  if (!script || result.outputFiles.length !== 1) throw new Error("Expected one Worker entry module")
  return [
    { type: "ESModule" as const, path: "worker.mjs", contents: script.text },
    { type: "CompiledWasm" as const, path: wasmPath, contents: await readFile(resolve(root, wasmPath)) },
  ]
}
