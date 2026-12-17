import { chmodSync, copyFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { auditNative } from "../portability/licenses"
import { execute, fingerprint, verifyExecutable } from "../portability/offline"
import { offlineCapabilities } from "./diagnostics"
import { generateManifest, verifyBundle } from "./manifest"
import { initialDataVersion } from "./release"

const pins = new Set([
  "@chester-hill-solutions/encoding@0.1.0 MIT", "@chester-hill-solutions/telemetry@0.1.0 MIT",
  "@chester-hill-solutions/vault@0.9.0 MIT", "@opentelemetry/api@1.10.0 Apache-2.0", "zod@4.6.7 MIT",
])

// Audit this executable separately from the three-source disposable storage probe.
function inventory(meta: string) {
  const { inputs } = JSON.parse(readFileSync(meta, "utf8"))
  const packages = new Set<string>()
  for (const file of Object.keys(inputs)) {
    const match = file.match(/.*node_modules\/((?:@[^/]+\/)?[^/]+)\//)
    if (!match?.[1]) continue
    const pkg = file.slice(0, match[0].length)
    const { name, version, license } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"))
    const entry = `${name}@${version} ${license}`
    if (name !== match[1] || !pins.has(entry)) throw new Error("Unreviewed package in installation graph")
    packages.add(entry)
  }
  if (packages.size !== pins.size) throw new Error("Review changed installation graph")
  return [...packages].sort()
}

async function build(directory: string, version: string) {
  const arch = process.arch
  if (process.platform !== "linux" || !["x64", "arm64"].includes(arch) || Bun.version !== "1.4.5")
    throw new Error("Build with the pinned Linux Bun 1.4.5 on the target architecture")
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Expected a numeric release triple")
  const bun = fingerprint(process.execPath)
  mkdirSync(directory, { mode: 0o700 })
  mkdirSync(join(directory, "bin"), { mode: 0o700 })
  const binary = join(directory, "bin/aboiteau")
  const meta = join(directory, "inputs.json")
  execute("Build installer", process.execPath, [
    "--no-env-file", "--no-install", "build", "--compile", "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig", "--compile-executable-path", process.execPath,
    "--define", "import.meta.main=false", "--define", `INSTALL_VERSION=${JSON.stringify(version)}`,
    "--metafile=" + meta, "--outfile=" + binary, "scripts/standalone-install/cli.ts",
  ])
  verifyExecutable(process.execPath, bun)
  chmodSync(binary, 0o700)
  const digest = fingerprint(binary)
  auditNative(execute("ELF inspection", "readelf", ["-d", binary]), "aboiteau")
  const packages = inventory(meta)
  unlinkSync(meta)
  const notices = [
    ["LICENSE", "LICENSE", "MIT"],
    ["node_modules/zod/LICENSE", "LICENSE-zod", "MIT"],
    ["node_modules/@opentelemetry/api/LICENSE", "LICENSE-otel", "Apache-2.0"],
  ] as const
  for (const [source, path] of notices) copyFileSync(source, join(directory, path))
  writeFileSync(join(directory, "components.json"), JSON.stringify({
    bun: { version: Bun.version, sha256: bun, license: "MIT", thirdPartyNotices: "review pending" },
    host: "glibc", sqlite: { version: process.versions.sqlite, license: "public domain" }, packages,
  }, null, 2))
  const manifest = await generateManifest(directory, {
    version, target: { os: "linux", arch: arch === "x64" ? "x64" : "arm64" },
    data: { min: initialDataVersion, max: initialDataVersion },
    dependencies: [],
    capabilities: offlineCapabilities,
    files: [
      { path: "bin/aboiteau", version, license: "see-components" },
      { path: "components.json", version, license: "MIT" },
      ...notices.map(([, path, license]) => ({ path, version, license })),
    ],
  })
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2))
  await verifyBundle(directory)
  console.log(JSON.stringify({ version, arch, bun, executable: digest }))
}

const [, , directory, version, extra] = process.argv
if (!directory || !version || extra !== undefined || process.getuid?.() === 0)
  throw new Error("Usage as unprivileged builder: bun scripts/standalone-install/build.ts NEW_DIRECTORY VERSION")
await build(resolve(directory), version)
