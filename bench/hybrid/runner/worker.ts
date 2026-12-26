import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { boundedDockerRunner, durableCreate } from "../../../scripts/workspace-check-docker"
import { cancellation, validateBatch, type Receipt, type Request } from "./contract"

// Feed withdrawal through the actual runner's input pump. There is no cancel API.
async function execute(request: Request, slot: number): Promise<Receipt> {
  const run = boundedDockerRunner(["./fixture", "payload", String(slot), request.scenario])
  const started = process.hrtime.bigint()
  const cancelled = new Error("input withdrawn")
  let timer: ReturnType<typeof setInterval> | undefined
  const inputStream = request.scenario === "cancel" ? new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setInterval(() => {
        if (existsSync("cancel") && readFileSync("cancel", "utf8") === cancellation(request)) {
          clearInterval(timer)
          controller.error(cancelled)
        }
      }, 2)
    },
  }) : undefined
  try {
    const result = await run([], { timeoutMs: request.timeoutMs, inputStream })
    const outcome = result.timedOut ? "timeout" : result.outputExceeded ? "overflow" : result.exitCode === 0 ? "complete" : "failed"
    const elapsedNs = String(process.hrtime.bigint() - started)
    return { request, outcome, exitCode: result.outputExceeded ? null : result.exitCode,
      stdout: { bytes: result.stdoutBytes, data: Buffer.from(result.stdout).toString("base64") },
      stderr: { bytes: result.stderrBytes, data: Buffer.from(result.stderr).toString("base64") },
      elapsedNs }
  } catch (error) {
    if (error !== cancelled) throw error
    return { request, outcome: "cancel", exitCode: null, stdout: { bytes: 0, data: "" },
      stderr: { bytes: 0, data: "" }, elapsedNs: String(process.hrtime.bigint() - started) }
  } finally {
    clearInterval(timer)
  }
}

appendFileSync("supervisor", process.pid + "\n")
const batch: Request[] = await Bun.file("batch.json").json()
validateBatch(batch)
const results = []
for (const [slot, item] of batch.entries()) {
  const result = await execute(item, slot)
  await durableCreate(".", `terminal-${item.operationID}.json`, JSON.stringify(result))
  results.push(result)
}
console.log(JSON.stringify(results))
