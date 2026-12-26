import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { openAuthority, provision, type Entry } from "./authority"
import { openProjection, readProjection, rebuild } from "./projection"

// These expected IDs come from the caller, independently of either database.
const first: Entry = { key: "op-1", intent: "reserve-1", receipt: "receipt-1", wake: "wake-1", state: "held" }
const second: Entry = { key: "op-2", intent: "reserve-2", receipt: "receipt-2", wake: "wake-2", state: "held" }

async function fixture(check: (root: string) => Promise<void>) {
  const root = mkdtempSync("/tmp/port-journal-")
  try {
    await provision(root)
    await check(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function interrupt(root: string, stage: string, directorySync = false) {
  const token = crypto.randomUUID()
  writeFileSync(root + "/marker", token, { mode: 0o600 })
  const command = [process.execPath, import.meta.dir + "/child.ts", stage, "1"]
  if (directorySync) command.push("--directory-sync")
  const child = Bun.spawn(command, {
    cwd: root, env: { JOURNAL_MARKER: token }, stdin: "ignore", stdout: "pipe", stderr: "ignore",
  })
  let message = ""
  const expiry = setTimeout(() => child.kill("SIGKILL"), 30_000)
  try {
    for await (const chunk of child.stdout) {
      message += Buffer.from(chunk).toString()
      if (message.includes("\n")) child.kill("SIGKILL")
    }
    await child.exited
    expect(child.signalCode).toBe("SIGKILL")
    expect(JSON.parse(message)).toEqual(stage === "after-ack" ? { stage, ack: first } : { stage })
  } finally {
    clearTimeout(expiry)
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
    await child.exited
  }
}

function restartCase(stage: string, directorySync: boolean) {
  const profile = directorySync ? "FULL with directory sync" : "FULL"
  test(`${profile} SIGKILL at ${stage} recovers the original request without duplicating a hold or wake`, () =>
    fixture(async root => {
      await interrupt(root, stage, directorySync)
      expect(existsSync(root + "/projection")).toBe(false)
      const source = await openAuthority(root, { directorySync })
      try {
        const committed = stage !== "before-commit"
        expect(await source.lookup(first.key)).toEqual(committed ? first : undefined)
        expect(await source.events()).toEqual(committed ? [first] : [])
        expect(await source.reserve(first.key, first.intent)).toEqual(first)
        expect(await source.reserve(first.key, first.intent)).toEqual(first)
        await expect(source.reserve(first.key, "different-intent")).rejects.toThrow(/conflict/i)
        expect(await source.events()).toEqual([first])
      } finally {
        await source.close()
      }
    }), 45_000)
}

for (const stage of ["before-commit", "after-commit", "after-ack"]) {
  restartCase(stage, false)
  restartCase(stage, true)
}
restartCase("before-directory-sync", true)

test("an unavailable projection cannot undo a committed hold or authorize another", () =>
  fixture(async root => {
    const source = await openAuthority(root)
    try {
      expect(await source.reserve(first.key, first.intent)).toEqual(first)
      writeFileSync(root + "/projection", "blocked", { mode: 0o600 })
      await expect(openProjection(root)).rejects.toThrow()
      expect(await source.lookup(first.key)).toEqual(first)
      expect(await source.reserve(first.key, first.intent)).toEqual(first)
      expect(await source.events()).toEqual([first])
    } finally {
      await source.close()
    }
  }), 45_000)

test("a healthy projection cannot replace missing or corrupt authority", () =>
  fixture(async root => {
    const db = await openProjection(root)
    try {
      const source = await openAuthority(root)
      try {
        await source.reserve(first.key, first.intent)
        await rebuild(db, await source.events())
      } finally {
        await source.close()
      }
      const file = root + "/workspace-tools.sqlite"
      renameSync(file, file + ".old")
      await expect(openAuthority(root)).rejects.toThrow(/authority unavailable/i)
      expect(existsSync(file)).toBe(false)
      writeFileSync(file, "damaged", { mode: 0o600 })
      await expect(openAuthority(root)).rejects.toThrow(/authority unavailable/i)
      renameSync(file + ".old", file)
      const damaged = new Database(file, { create: false, readwrite: true })
      try {
        expect(damaged.run("DELETE FROM kv WHERE key = 'wake/wake-1'").changes).toBe(1)
      } finally {
        damaged.close()
      }
      await expect(openAuthority(root)).rejects.toThrow(/authority unavailable/i)
      expect(await readProjection(db)).toEqual([first])
    } finally {
      await db.close()
    }
  }), 45_000)

test("an interrupted stale projection rebuild converges twice from the original journal", () =>
  fixture(async root => {
    const stale = { ...first, wake: "old-wake" }
    const source = await openAuthority(root)
    try {
      await source.reserve(first.key, first.intent)
      const db = await openProjection(root)
      try {
        expect(await readProjection(db)).toEqual([])
        await rebuild(db, await source.events())
        await source.reserve(second.key, second.intent)
        expect(await readProjection(db)).toEqual([first])
        expect(await source.lookup(second.key)).toEqual(second)
        // A committed stale row must be distinguishable from a partial replay
        // which deletes everything and inserts only the first current row.
        await db.exec("UPDATE projection SET wake = 'old-wake'")
        expect(await readProjection(db)).toEqual([stale])
      } finally {
        await db.close()
      }
    } finally {
      await source.close()
    }
    await interrupt(root, "mid-projection")
    await interrupt(root, "mid-projection")
    const recovered = await openAuthority(root)
    try {
      const entries = await recovered.events()
      expect(entries).toEqual([first, second])
      const db = await openProjection(root)
      try {
        expect(await readProjection(db)).toEqual([stale])
        for (let attempt = 0; attempt < 2; attempt++) {
          await rebuild(db, entries)
          expect(await readProjection(db)).toEqual([first, second])
        }
        expect(await recovered.events()).toEqual([first, second])
      } finally {
        await db.close()
      }
    } finally {
      await recovered.close()
    }
  }), 90_000)

test("a failed directory sync poisons the handle, including a fresh same-key retry failure", () =>
  fixture(async root => {
    for (let i = 0; i < 2; i++) {
      let attempts = 0
      const source = await openAuthority(root, {
        directorySync: true,
        beforeDirectorySync() {
          if (++attempts === 1) throw Object.assign(new Error("Injected flush failure"), { code: "EIO" })
        },
      })
      try {
        await expect(source.reserve(first.key, first.intent)).rejects.toThrow(/commit uncertain/i)
        await expect(source.reserve(first.key, first.intent)).rejects.toThrow(/reopen/i)
        await expect(source.reserve(second.key, second.intent)).rejects.toThrow(/reopen/i)
        await expect(source.lookup(first.key)).rejects.toThrow(/reopen/i)
        await expect(source.events()).rejects.toThrow(/reopen/i)
        expect(attempts).toBe(1)
      } finally {
        await source.close()
      }
    }
    const reopened = await openAuthority(root, { directorySync: true })
    try {
      expect(await reopened.lookup(first.key)).toEqual(first)
      expect(await reopened.lookup(second.key)).toBeUndefined()
      expect(await reopened.reserve(first.key, first.intent)).toEqual(first)
      await expect(reopened.reserve(first.key, "changed")).rejects.toThrow(/conflict/i)
      expect(await reopened.events()).toEqual([first])
    } finally {
      await reopened.close()
    }
  }))

test("a controller cannot overlap a reservation and a retry through the directory barrier", () =>
  fixture(async root => {
    let barriers = 0
    const source = await openAuthority(root, {
      directorySync: true,
      beforeDirectorySync() { barriers++ },
    })
    try {
      const original = source.reserve(first.key, first.intent)
      await expect(source.reserve(first.key, first.intent)).rejects.toThrow(/busy/i)
      expect(await original).toEqual(first)
      expect(await source.reserve(first.key, first.intent)).toEqual(first)
      expect(barriers).toBe(2)
      await expect(source.reserve("op-11", "reserve-11")).rejects.toThrow(/invalid synthetic/i)
      expect(await source.events()).toEqual([first])
    } finally {
      await source.close()
    }
  }))
