import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { queueDir } from "./queue"

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"

// Bundle the reviewed code once. A later checkout, including an untrusted PR,
// cannot replace the hook logic, load .env or run its package scripts.
export async function install(root: string) {
  const config = spawnSync("git", ["config", "--get", "core.hooksPath"], { cwd: root })
  if (config.status !== 1) throw new Error("Custom hooks path")
  const hooks = join(queueDir(root), "..", "..", "hooks")
  const hook = join(hooks, "post-commit")
  const bundle = join(hooks, "abby-local.mjs")
  if (existsSync(hook) || existsSync(bundle)) throw new Error("Existing hook")
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, "post-commit.ts")],
    target: "bun", define: { "import.meta.main": "false" },
  })
  const [script] = built.outputs
  if (!built.success || !script || built.outputs.length !== 1) throw new Error("Build failed")
  mkdirSync(hooks, { recursive: true })
  writeFileSync(bundle, await script.text(), { flag: "wx", mode: 0o600 })
  writeFileSync(hook, [
    "#!/bin/sh",
    'root=$(pwd -P) || exit 0',
    'cd "${0%/*}" || exit 0',
    '/usr/bin/env -i PATH=/usr/bin:/bin ' + quote(process.execPath) +
      ' --no-env-file --no-install ./abby-local.mjs "$root" 2>/dev/null || echo "Abby check unavailable"',
    "exit 0", "",
  ].join("\n"), { flag: "wx", mode: 0o700 })
}
