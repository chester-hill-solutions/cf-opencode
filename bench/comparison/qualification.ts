import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fixtureFiles, referenceFiles } from "./fixtures"
import mutations from "./mutations.json"
import { tasks, type CodingTask } from "./protocol"

type Mutation = typeof mutations[number]

export function validateCases(cases: Mutation[]) {
  const ids = new Set<string>()
  for (const { task, id } of cases) {
    if (!tasks.some(t => t.id === task) || !/^[a-z]+(-[a-z]+)*$/.test(id) || ["reference", "base"].includes(id) || ids.has(id)) {
      throw new Error("Invalid or repeated mutation: " + id)
    }
    ids.add(id)
  }
  for (const task of tasks) {
    if (!cases.some(m => m.task === task.id)) throw new Error("Missing mutations for " + task.id)
  }
}

export async function bundleOracle() {
  const built = await Bun.build({ entrypoints: [resolve(import.meta.dir, "oracle.ts")], target: "bun", minify: false })
  if (!built.success || built.outputs.length !== 1) throw new AggregateError(built.logs, "Trusted oracle bundling failed")
  return built.outputs[0].text()
}

function variant(task: CodingTask, mutation: Mutation) {
  const { file = "src/index.ts", from, to, id } = mutation
  const source = referenceFiles[task.repo][file]
  if (!source || !from || from === to || source.split(from).length !== 2) throw new Error("Stale mutation: " + id)
  return { ...fixtureFiles[task.repo], ...referenceFiles[task.repo], [file]: source.replace(from, () => to) }
}

// Only repository-owned controls run here. Model output stays inside the isolated evaluator.
async function run(args: string[], cwd: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", ...args], {
    cwd, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH },
  })
  const timer = setTimeout(() => child.kill(9), 8000)
  try {
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { code, out: out.trim(), err }
  } finally { clearTimeout(timer) }
}

const baseReasons: Record<string, string> = {
  L1: "leading-bom", L2: "invalid-amount", L3: "special-keys", L4: "merge-deduplication", L5: "preserve-output",
  Q1: "release-slot", Q2: "priority-order", Q3: "queued-abort", Q4: "limit-range", Q5: "idle-method",
}

function isRejection(out: string, taskID: string, expected: string) {
  const receipt = JSON.parse(out)
  return receipt.taskID === taskID && receipt.passed === false && typeof receipt.reason === "string" &&
    receipt.reason === (expected === "base" ? baseReasons[taskID] : expected)
}

export function verifyResult(taskID: string, expected: string, result: { code: number; out: string; err: string }) {
  const { code, out, err } = result
  if (expected === "reference" && code === 0 && out === JSON.stringify({ taskID, passed: true })) return
  if (code === 2 && expected !== "reference" && isRejection(out, taskID, expected)) return
  throw new Error(`${taskID} ${expected} failed qualification (exit ${code}): ${out} ${err.slice(0, 500)}`)
}

export async function checkPublicTests(dir: string, name: string) {
  const { code, err } = await run(["test"], dir)
  if (code !== 0 || !/\b[1-9]\d* pass\b/.test(err)) throw new Error("Invalid public control: " + name + " " + err.slice(0, 300))
}

export async function qualifyTask(task: CodingTask, root: string, base: string, reference: string) {
  const check = async (dir: string, expected: string) => {
    const args = [join(root, "oracle.js"), task.id, dir]
    verifyResult(task.id, expected, await run(args, root))
    // Also qualify the local Darwin fallback against these same trusted controls.
    if (task.id === "L5" && process.platform === "linux") {
      verifyResult(task.id, expected, await run([...args, "--portable-check"], root))
    }
  }
  await check(base, "base")
  await check(reference, "reference")
  const rejected: string[] = []
  for (const mutation of mutations.filter(m => m.task === task.id)) {
    const dir = join(root, "variant-" + mutation.id)
    for (const [path, content] of Object.entries(variant(task, mutation))) {
      await mkdir(dirname(join(dir, path)), { recursive: true })
      await writeFile(join(dir, path), content)
    }
    await checkPublicTests(dir, mutation.id)
    await check(dir, mutation.id)
    rejected.push(mutation.id)
  }
  return { taskID: task.id, baseRejected: true, referencePassed: true, rejected }
}

export async function prepareOracle(root: string, requirePreflight: boolean) {
  validateCases(mutations)
  const source = await bundleOracle()
  if (requirePreflight) {
    const generated = Bun.file(resolve(import.meta.dir, "../../.wrangler/comparison-preflight/oracle-source.ts"))
    if (await generated.text() !== oracleModule(source)) throw new Error("Stale comparison oracle. Run offline preflight again.")
  }
  await writeFile(join(root, "oracle.js"), source)
}

export function oracleModule(source: string) {
  return `export const TRUSTED_ORACLE = ${JSON.stringify(source)}\n`
}
