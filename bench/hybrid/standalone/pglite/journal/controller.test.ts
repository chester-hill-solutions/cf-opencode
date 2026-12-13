import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { openController, provisionController } from "./controller"

const first = { key: "op-1", intent: "reserve-1", receipt: "receipt-1", wake: "wake-1", state: "held" } as const

async function fixture(check: (root: string) => Promise<void>) {
  const root = mkdtempSync("/tmp/port-journal-")
  try {
    writeFileSync(root + "/marker", crypto.randomUUID(), { mode: 0o600 })
    await provisionController(root)
    await check(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function* messages(stream: ReadableStream<Uint8Array>) {
  let pending = ""
  for await (const chunk of stream) {
    const lines = (pending + Buffer.from(chunk).toString()).split("\n")
    pending = lines.pop() ?? ""
    for (const line of lines) yield JSON.parse(line)
  }
  if (pending) throw new Error("Incomplete child message")
}

function start(root: string, stage: string) {
  const processUnderTest = Bun.spawn([process.execPath, import.meta.dir + "/controller-child.ts", stage], {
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

function contents(root: string) {
  return readdirSync(root).sort().map(name => [name, readFileSync(root + "/" + name)])
}

// Run both an opener and a provisioner while another process holds the fence.
// The loser must exit with a specific refusal, not merely crash or time out.
async function checkBlocked(root: string) {
  const prior = contents(root)
  const contenders = ["contend", "provision"].map(stage => start(root, stage))
  try {
    for (const contender of contenders) {
      expect(await contender.next()).toEqual({ busy: true })
      await contender.refused()
    }
    expect(contents(root)).toEqual(prior)
  } finally {
    await Promise.all(contenders.map(child => child.stop()))
  }
}

test("simultaneous starts yield exactly one idle owner until SIGKILL", () =>
  fixture(async root => {
    const candidates = [start(root, "race"), start(root, "race")]
    try {
      for (const child of candidates) expect(await child.next()).toEqual({ ready: true })
      writeFileSync(root + "/go", "", { flag: "wx", mode: 0o600 })
      const outcomes = await Promise.all(candidates.map(child => child.next()))
      const winner = outcomes.findIndex(event => event.stage === "race")
      expect(winner).toBeGreaterThanOrEqual(0)
      expect(outcomes[1 - winner]).toEqual({ busy: true })
      await candidates[1 - winner].refused()
      await checkBlocked(root)
      expect(await candidates[winner].stop()).toBe("SIGKILL")
    } finally {
      await Promise.all(candidates.map(child => child.stop()))
    }
    const next = await openController(root)
    try {
      expect(await next.events(next.generation)).toEqual([])
    } finally {
      await next.close()
    }
  }), 45_000)

async function recover(root: string, old: string, committed: boolean) {
  const next = await openController(root)
  const current = next.generation
  try {
    expect(current).not.toBe(old)
    let entered = false
    await expect(next.reserve(old, "op-2", "reserve-2", () => { entered = true })).rejects.toThrow(/stale/i)
    expect(entered).toBe(false)
    await expect(next.lookup(old, first.key)).rejects.toThrow(/stale/i)
    await expect(next.events(old)).rejects.toThrow(/stale/i)
    expect(await next.lookup(current, "op-2")).toBeUndefined()
    expect(await next.lookup(current, first.key)).toEqual(committed ? first : undefined)
    expect(await next.events(current)).toEqual(committed ? [first] : [])
    expect(await next.reserve(current, first.key, first.intent)).toEqual(first)
    expect(await next.reserve(current, first.key, first.intent)).toEqual(first)
    await expect(next.reserve(current, first.key, "different")).rejects.toThrow(/conflict/i)
    expect(await next.events(current)).toEqual([first])
  } finally {
    await next.close()
  }
}

for (const stage of ["before-commit", "before-sync", "after-sync", "after-ack"]) {
  test(`SIGKILL ${stage} releases the owner and fences delayed commands`, () =>
    fixture(async root => {
      const owner = start(root, stage)
      let generation: string
      try {
        const event = await owner.next()
        generation = event.generation
        expect(typeof generation).toBe("string")
        const barriers = stage === "before-commit" ? 0 : 1
        const ack = stage === "after-ack" ? { ack: first } : {}
        expect(event).toEqual({ stage, generation, barriers, ...ack })
        await checkBlocked(root)
      } finally {
        expect(await owner.stop()).toBe("SIGKILL")
      }
      await recover(root, generation, stage !== "before-commit")
    }), 45_000)
}

test("uncertain directory sync prevents further work and keeps the fence until close", () =>
  fixture(async root => {
    let barriers = 0
    const fault = Object.assign(new Error("EIO at /synthetic/private-ledger"), { code: "EIO" })
    const owner = await openController(root, {
      beforeDirectorySync() {
        barriers++
        throw fault
      },
    })
    const generation = owner.generation
    try {
      const failure = await owner.reserve(generation, first.key, first.intent).catch((error: unknown) => error)
      if (!(failure instanceof Error)) throw new Error("Expected an uncertain commit")
      expect(failure.message).toBe("Commit uncertain. Inspect the original request before retrying.")
      expect(failure.cause).toBe(fault)
      expect(JSON.stringify(failure)).not.toContain("/synthetic/private-ledger")
      await expect(owner.reserve(generation, "op-2", "reserve-2")).rejects.toThrow(/uncertain/i)
      await expect(owner.lookup(generation, first.key)).rejects.toThrow(/uncertain/i)
      await expect(owner.events(generation)).rejects.toThrow(/uncertain/i)
      expect(barriers).toBe(1)
      await checkBlocked(root)
    } finally {
      await owner.close()
    }
    await recover(root, generation, true)
  }), 45_000)

test("overlap cannot release a live owner and a closed owner cannot affect its successor", () =>
  fixture(async root => {
    const owner = await openController(root)
    const generation = owner.generation
    try {
      const pending = owner.reserve(generation, first.key, first.intent)
      const overlap = owner.reserve(generation, "op-2", "reserve-2")
      const closing = owner.close()
      await expect(overlap).rejects.toThrow(/busy/i)
      await expect(closing).rejects.toThrow(/busy/i)
      expect(await pending).toEqual(first)
      await checkBlocked(root)
      const draining = owner.close()
      await expect(owner.reserve(generation, "op-2", "reserve-2")).rejects.toThrow(/stale/i)
      await draining
    } finally {
      await owner.close()
    }
    const successor = await openController(root)
    try {
      await owner.close()
      await expect(owner.reserve(generation, "op-2", "reserve-2")).rejects.toThrow(/stale/i)
      await checkBlocked(root)
      expect(await successor.events(successor.generation)).toEqual([first])
    } finally {
      await successor.close()
    }
  }), 45_000)

test("an automatic SQLite rollback preserves the diagnostic and stops work until reconciliation", () =>
  fixture(async root => {
    const owner = await openController(root)
    const token = owner.generation
    const fault = new Database(root + "/workspace-tools.sqlite", { create: false, readwrite: true })
    try {
      await expect(owner.reserve(token, "op-11", "reserve-11")).rejects.toThrow(/invalid/i)
      expect(await owner.reserve(token, first.key, first.intent)).toEqual(first)
      await expect(owner.reserve(token, first.key, "different")).rejects.toThrow(/conflict/i)
      expect(await owner.events(token)).toEqual([first])

      fault.exec(`CREATE TRIGGER abort_wake BEFORE INSERT ON kv WHEN NEW.key = 'wake/wake-2'
        BEGIN SELECT RAISE(ROLLBACK, 'injected wake failure'); END`)
      await expect(owner.reserve(token, "op-2", "reserve-2")).rejects.toThrow("injected wake failure")
      fault.exec("DROP TRIGGER abort_wake")
      await expect(owner.reserve(token, "op-2", "reserve-2")).rejects.toThrow(/uncertain/i)
      await expect(owner.lookup(token, first.key)).rejects.toThrow(/uncertain/i)
      await expect(owner.events(token)).rejects.toThrow(/uncertain/i)
      await checkBlocked(root)
    } finally {
      fault.close()
      await owner.close()
    }
    await recover(root, token, true)
  }), 45_000)
