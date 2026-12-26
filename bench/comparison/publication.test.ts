import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixtureFiles } from "./fixtures"
import { checkTask } from "./oracle"

// Keep the starter's summarize unchanged. L5 permits validation in the CLI
// and does not prescribe the temporary name or the choice of rename API.
function candidate(fault: {
  read?: string
  parse?: string
  invalid?: string
  publish?: string
} = {}) {
  return `import { renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { parseLines, summarize, type Entry } from "./index"
const [input, output] = process.argv.slice(2)
const stage = join(dirname(output), ".report-" + crypto.randomUUID())
const source = await Bun.file(input).text().catch(error => { ${fault.read ?? ""}; throw error })
let rows: Entry[]
try { rows = parseLines(source) as Entry[] }
catch (error) { ${fault.parse ?? ""}; throw error }
const totals = new Map<string, number>()
for (const row of rows) {
  const next = (totals.get(row.currency) ?? 0) + row.cents
  if (!row.currency || typeof row.currency !== "string" || !Number.isSafeInteger(row.cents) || !Number.isSafeInteger(next)) {
    ${fault.invalid ?? ""}
    throw new Error("invalid summary")
  }
  totals.set(row.currency, next)
}
const text = JSON.stringify(summarize(rows)) + "\\n"
try {
  writeFileSync(stage, text, { flag: "wx" })
  ${fault.publish ?? "renameSync(stage, output)"}
} finally { rmSync(stage, { force: true }) }
`
}

async function grade(cli: string, portable: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "ledger-publication-"))
  try {
    await mkdir(join(dir, "src"))
    await writeFile(join(dir, "src/index.ts"), fixtureFiles.ledger["src/index.ts"])
    await writeFile(join(dir, "src/cli.ts"), cli)
    await checkTask("L5", dir, portable)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

const damage = 'writeFileSync(output, "lost")'
const debris = 'writeFileSync(stage, "left behind")'
const failures = [
  { name: "missing input damages output", fault: { read: damage }, reason: "preserve-output" },
  { name: "malformed JSON damages output", fault: { parse: damage }, reason: "preserve-output" },
  { name: "malformed JSON deletes output", fault: { parse: "unlinkSync(output)" }, reason: "preserve-output" },
  { name: "invalid summary damages output", fault: { invalid: damage }, reason: "invalid-summary" },
  { name: "invalid summary exits successfully", fault: { invalid: "process.exit(0)" }, reason: "invalid-summary" },
  { name: "malformed JSON leaves a sibling", fault: { parse: debris }, reason: "cleanup-output" },
  { name: "invalid summary leaves a sibling", fault: { invalid: debris }, reason: "cleanup-output" },
  { name: "success leaves a sibling", fault: { publish: 'renameSync(stage, output); writeFileSync(stage + ".extra", text)' }, reason: "cleanup-output" },
]

const gaps = [
  ["unlink then write", "await unlink(output).catch(() => {}); await Bun.write(output, text)"],
  ["unlink then rename", "unlinkSync(output); renameSync(stage, output)"],
  ["rename then finish in place", 'writeFileSync(stage, ""); renameSync(stage, output); writeFileSync(output, text)'],
  ["rename empty then rename complete", `writeFileSync(stage, "")
  renameSync(stage, output)
  writeFileSync(stage, text, { flag: "wx" })
  renameSync(stage, output)`],
] as const

for (const portable of process.platform === "linux" ? [false, true] : [false]) {
  describe(portable ? "L5 portable observer" : "L5 default observer", () => {
    test("accepts CLI-local validation and synchronous sibling replacement", async () => {
      await grade(candidate(), portable)
    })
    for (const { name, fault, reason } of failures) {
      test(name, async () => {
        await expect(grade(candidate(fault), portable)).rejects.toThrow(reason)
      })
    }
    for (const [name, publish] of gaps) {
      test("rejects a publication gap without a delay: " + name, async () => {
        await expect(grade(candidate({ publish }), portable)).rejects.toThrow("continuous-output")
      })
    }
  })
}
