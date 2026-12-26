import { priorFile } from "./lib/quality-history.mjs"
import { selfcheck } from "../bench/comparison/prepare.ts"

// Keep previously covered defects even when other mutations are added to the same task.
const previous = priorFile(process.cwd(), "bench/comparison/mutations.json") ?? []
const result = await selfcheck()
for (const { task, id } of previous) {
  if (!result.observed.some(row => row.taskID === task && row.rejected.includes(id))) {
    throw new Error(`Lost grader coverage for ${task}/${id}`)
  }
}
const rejected = result.observed.flatMap(row => row.rejected)
process.stdout.write(`check:graders: ${result.observed.length} base/reference pairs, ${rejected.length} mutations rejected, zero provider calls\n`)
