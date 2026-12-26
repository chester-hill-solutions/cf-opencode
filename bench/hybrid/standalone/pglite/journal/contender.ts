import { expect } from "bun:test"
import { readFileSync } from "node:fs"

async function* messages(stream: ReadableStream<Uint8Array>) {
  let pending = ""
  for await (const chunk of stream) {
    const lines = (pending + Buffer.from(chunk).toString()).split("\n")
    pending = lines.pop() ?? ""
    for (const line of lines) yield JSON.parse(line)
  }
  if (pending) throw new Error("Incomplete child message")
}

export function start(root: string, stage: string, script = import.meta.dir + "/controller-child.ts") {
  const processUnderTest = Bun.spawn([process.execPath, "--no-env-file", "--no-install", script, stage], {
    cwd: root, env: { JOURNAL_MARKER: readFileSync(root + "/marker", "utf8") },
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
  })
  const replies = messages(processUnderTest.stdout)
  let expired = false
  const deadline = setTimeout(() => {
    expired = true
    processUnderTest.kill("SIGKILL")
  }, 15_000)
  return {
    async next() {
      const event = await replies.next()
      if (event.done) throw new Error("Missing " + stage + " signal")
      return event.value
    },
    async refused() {
      expect(await processUnderTest.exited).toBe(1)
      expect((await replies.next()).done).toBe(true)
    },
    async stop() {
      clearTimeout(deadline)
      if (processUnderTest.exitCode === null && !processUnderTest.signalCode) processUnderTest.kill("SIGKILL")
      await processUnderTest.exited
      if (expired) throw new Error("Timed out at " + stage)
      return processUnderTest.signalCode
    },
  }
}
