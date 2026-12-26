import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

const workflowDir = resolve(import.meta.dir, "../../.github/workflows")
const workflowFiles = readdirSync(workflowDir)
  .filter(name => name.endsWith(".yml") || name.endsWith(".yaml"))
  .sort()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`expected mapping for ${label}`)
  return value
}

function nonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0
}

function parseWorkflowFile(name: string): unknown {
  return Bun.YAML.parse(readFileSync(resolve(workflowDir, name), "utf8"))
}

function collectRunnerRefs(value: unknown, path: string, found: string[]): void {
  if (typeof value === "string") {
    if (/\brunner\.[A-Za-z_][A-Za-z0-9_]*\b/.test(value)) found.push(`${path}: ${value}`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectRunnerRefs(item, `${path}[${index}]`, found))
    return
  }
  if (!isRecord(value)) return
  for (const [key, child] of Object.entries(value)) collectRunnerRefs(child, `${path}.${key}`, found)
}

function collectJobRunnerRefs(jobName: string, job: unknown, found: string[]): void {
  if (!isRecord(job)) return
  for (const [key, value] of Object.entries(job)) {
    if (key !== "steps") collectRunnerRefs(value, `jobs.${jobName}.${key}`, found)
  }
}

/** Find runner.* references outside step bodies (job-level env/if/name/etc. and workflow-level fields). */
export function outOfStepRunnerRefs(workflow: unknown): string[] {
  if (!isRecord(workflow)) return []
  const found: string[] = []
  for (const [key, value] of Object.entries(workflow)) {
    if (key !== "jobs") collectRunnerRefs(value, key, found)
  }
  if (isRecord(workflow.jobs)) {
    for (const [jobName, job] of Object.entries(workflow.jobs)) collectJobRunnerRefs(jobName, job, found)
  }
  return found
}

function stepProblems(file: string, jobName: string, step: unknown, index: number): string[] {
  const label = `${file}: jobs.${jobName}.steps[${index}]`
  if (!isRecord(step)) return [`${label} must be a mapping`]
  const hasUses = nonEmptyString(step.uses)
  const hasRun = nonEmptyString(step.run)
  if (!hasUses && !hasRun) return [`${label} needs uses or run`]
  if (hasUses && hasRun) return [`${label} has both uses and run`]
  return []
}

function jobProblems(file: string, jobName: string, job: unknown): string[] {
  const label = `${file}: jobs.${jobName}`
  if (!isRecord(job)) return [`${label} must be a mapping`]
  if (typeof job.uses === "string" && job.steps === undefined) return []
  const problems: string[] = []
  if (job["runs-on"] === undefined) problems.push(`${label} missing runs-on`)
  if (!Array.isArray(job.steps)) {
    problems.push(`${label} must have a steps array`)
    return problems
  }
  job.steps.forEach((step, index) => problems.push(...stepProblems(file, jobName, step, index)))
  return problems
}

function schemaProblems(file: string, workflow: unknown): string[] {
  if (!isRecord(workflow)) return [`${file}: workflow root must be a mapping`]
  if (!Object.hasOwn(workflow, "on")) return [`${file}: missing on trigger`]
  if (!isRecord(workflow.jobs) || Object.keys(workflow.jobs).length === 0) {
    return [`${file}: jobs must be a non-empty mapping`]
  }
  return Object.entries(workflow.jobs).flatMap(([jobName, job]) => jobProblems(file, jobName, job))
}

function workflowProblems(file: string): string[] {
  let parsed: unknown
  try {
    parsed = parseWorkflowFile(file)
  } catch (error) {
    return [`${file}: YAML parse failed: ${String(error)}`]
  }
  return schemaProblems(file, parsed)
}

function g1Job(): Record<string, unknown> {
  const workflow = requireRecord(parseWorkflowFile("g1-deployed-qualification.yml"), "workflow")
  const jobs = requireRecord(workflow.jobs, "jobs")
  return requireRecord(jobs.qualify, "jobs.qualify")
}

function namedStep(job: Record<string, unknown>, name: string): Record<string, unknown> {
  const steps = requireRecord({ steps: job.steps }, "steps").steps
  if (!Array.isArray(steps)) throw new Error("steps must be an array")
  const step = steps.filter(isRecord).find(item => item.name === name)
  if (!step) throw new Error(`missing step: ${name}`)
  return step
}

describe("GitHub workflow validation", () => {
  test("rejects runner.* references at job or workflow level but permits them inside step bodies", () => {
    const bad = {
      on: "workflow_dispatch",
      env: { ROOT: "${{ runner.temp }}/x" },
      jobs: {
        qualify: {
          "runs-on": "ubuntu-latest",
          env: { RECEIPTS: "${{ runner.temp }}/receipts" },
          steps: [{ run: "echo ok" }],
        },
      },
    }
    expect(outOfStepRunnerRefs(bad)).toEqual([
      "env.ROOT: ${{ runner.temp }}/x",
      "jobs.qualify.env.RECEIPTS: ${{ runner.temp }}/receipts",
    ])
    const good = {
      on: "workflow_dispatch",
      jobs: {
        qualify: {
          "runs-on": "ubuntu-latest",
          env: { STATIC: "value" },
          steps: [
            { run: "echo ok", env: { RECEIPTS: "${{ runner.temp }}/receipts" } },
            { uses: "actions/upload-artifact@v4", with: { path: "${{ runner.temp }}/x.json" } },
          ],
        },
      },
    }
    expect(outOfStepRunnerRefs(good)).toEqual([])
  })

  test("all repository workflows parse as YAML and satisfy actionlint-style structure checks", () => {
    expect(workflowFiles.length).toBeGreaterThan(0)
    expect(workflowFiles.flatMap(workflowProblems)).toEqual([])
  })

  test("no repository workflow uses runner.* outside a step body", () => {
    const failures = workflowFiles.flatMap(file => {
      const refs = outOfStepRunnerRefs(parseWorkflowFile(file))
      return refs.map(ref => `${file}: ${ref}`)
    })
    expect(failures).toEqual([])
  })

  test("G1 workflow keeps receipts path at step level and preserves confirm/protected-env/cleanup semantics", () => {
    const workflow = parseWorkflowFile("g1-deployed-qualification.yml")
    const job = g1Job()
    const env = requireRecord(job.env, "jobs.qualify.env")
    expect(job.environment).toBe("g1-staging-qualification")
    expect(job.if).toBe("inputs.confirm == 'run-disposable-g1-qualification'")
    expect(env.G1_RECEIPT_DIR).toBeUndefined()
    expect(outOfStepRunnerRefs(workflow)).toEqual([])
    const suites = namedStep(job, "Run deployed G1 qualification suites")
    const upload = namedStep(job, "Upload allowlisted redacted receipts")
    const cleanup = namedStep(job, "Cleanup disposable staging resources")
    expect(requireRecord(suites.env, "suites env").G1_RECEIPT_DIR).toBe("${{ runner.temp }}/g1-receipts")
    expect(String(requireRecord(upload.with, "upload with").path)).toContain("g1-*.json")
    expect(String(requireRecord(upload.with, "upload with").path)).toContain("g1-*.md")
    expect(cleanup.if).toBe("${{ always() }}")
    expect(requireRecord(cleanup.env, "cleanup env").G1_RECEIPT_DIR).toBe("${{ runner.temp }}/g1-receipts")
    expect(String(cleanup.run)).toContain("staging-deploy.ts --teardown")
  })
})
