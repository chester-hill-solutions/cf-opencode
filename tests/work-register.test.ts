import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"

const root = join(import.meta.dir, "..")
const read = (file: string) => readFileSync(join(root, file), "utf8")
const plan = "docs/roadmap.md"
const documents = ["README.md", "AGENTS.md", "TODO.md", plan]

test("each work item has one stable ID and a complete, dated handoff linked to the plan", () => {
  const seen = new Set<string>()
  for (const row of read("TODO.md").split("\n")) {
    if (!row.startsWith("|") || row.startsWith("| ID |") || row.startsWith("| ---")) continue
    const fields = row.slice(1, -1).split("|").map(cell => cell.trim())
    expect(fields, row).toHaveLength(7)
    expect(fields, row).not.toContain("")
    const id = fields[0] ?? ""
    expect(id).toMatch(/^[A-Z][A-Z0-9]*(?:-[a-zA-Z0-9]+)*$/)
    expect(seen.has(id.toUpperCase()), "Duplicate work item " + id).toBe(false)
    seen.add(id.toUpperCase())
    expect(fields[2]).toMatch(/^\d{4}-\d{2}-\d{2} · .+/)
    expect(fields[6]).toMatch(/\]\(docs\/roadmap\.md#[\w-]+\)/)
  }
  expect(seen.size).toBeGreaterThan(0)
})

function hasAnchor(file: string, anchor: string) {
  const body = read(file)
  if (body.includes('id="' + anchor + '"')) return true
  return [...body.matchAll(/^#+ (.+)$/gm)].some(([, heading]) =>
    heading?.toLowerCase().replace(/[^\w -]/g, "").replaceAll(" ", "-") === anchor)
}

for (const file of documents) {
  test(file + " connects the plan, register and instructions without dangling local links", () => {
    const linked = new Set([file])
    for (const [, link] of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (!link || /^(?:\w+:|\/)/.test(link)) continue
      const [path, anchor] = link.split("#")
      const target = path ? relative(root, join(root, dirname(file), path)) : file
      // The plan also contains historical references outside the active register.
      if (file === plan && !documents.includes(target)) continue
      expect(existsSync(join(root, target)), file + " → " + link).toBe(true)
      if (anchor) expect(hasAnchor(target, anchor), file + " → " + link).toBe(true)
      linked.add(target)
    }
    for (const other of documents) expect(linked.has(other), "Missing link to " + other).toBe(true)
  })
}
