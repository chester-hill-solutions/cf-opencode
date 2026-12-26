import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const smoke = join(import.meta.dir, "../scripts/smoke-container.sh")
const markers = {
  workspace: ["smoke.txt", ".stow/index.json", ".stow/manifest.json"],
  state: ["./smoke-state.txt", "./stow/identity.json", "./stow/registry/example.json"],
}

function check(kind: keyof typeof markers, names: string[], damage = false) {
  const root = mkdtempSync(join(tmpdir(), "checkpoint-"))
  try {
    for (const name of new Set(names)) {
      const file = join(root, name)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, "fixture")
    }
    const tar = Bun.spawnSync(["tar", "czf", "checkpoint.tgz", "-T", "-"], {
      cwd: root, stdin: Buffer.from(names.join("\n") + "\n"),
    })
    expect(tar.exitCode, tar.stderr.toString()).toBe(0)
    const path = join(root, "checkpoint.tgz")
    if (damage) truncateSync(path, statSync(path).size - 6)
    return Bun.spawnSync(["bash", "-c", 'source "$1"; check_archive "$2" checkpoint.tgz members', "test", smoke, kind], { cwd: root })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

for (const kind of ["state", "workspace"] as const) {
  test(kind + " validates the complete listing even when markers occur first", () => {
    const members = [...markers[kind], ...Array<string>(4200).fill("more-members-after-early-marker.txt")]
    const good = check(kind, members)
    expect(good.exitCode, good.stderr.toString()).toBe(0)
    const damaged = check(kind, members, true)
    expect(damaged.exitCode).not.toBe(0)
    expect(damaged.stderr.toString()).toContain("cannot list " + kind + " archive")
  })

  test(kind + " rejects each missing root marker despite nested lookalikes", () => {
    for (const missing of markers[kind]) {
      const members = markers[kind].map(name => name === missing ? "nested/" + name : name)
      expect(check(kind, members).exitCode, missing).not.toBe(0)
    }
  })
}
