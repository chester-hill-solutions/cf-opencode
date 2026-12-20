import { expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneWorkspaceLedger } from "../../../scripts/standalone-workspace-ledger"
import { openObjectiveReader, openObjectiveStow } from "./objective-stow.mjs"

const operation = "approved-turn:patch_contract"

test("cold lookup refuses absent intent storage without provisioning a replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "objective-missing-"))
  try {
    await expect(openObjectiveReader(root)).rejects.toThrow(/ENOENT/)
    expect(await readdir(root)).toEqual([])
  } finally { await rm(root, { recursive: true, force: true }) }
})

const files = [
  { path: "bin/tool", mode: 0o755, data: Uint8Array.of(0, 255, 128) },
  { path: "contract.json", mode: 0o644, data: new TextEncoder().encode('{"mills":1000}\n') },
]

async function fixture(run: (store: Awaited<ReturnType<typeof openObjectiveStow>>, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "objective-stow-"))
  try {
    const store = await openObjectiveStow(root)
    try { await run(store, root) } finally { await store.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
}

test("recover by operation, not identical later bytes, another real edit or a readable losing candidate", () =>
  fixture(async store => {
    const parent = await store.seed([{ ...files[1], data: Uint8Array.of(123, 125) }])
    const selected = await store.edit(operation, parent.revisionID, files)
    const other = await store.edit("other", selected.revisionID, files)
    const loser = await store.edit("loser", parent.revisionID, files)
    const later = await store.advance()
    expect(new Set([selected.revisionID, other.revisionID, loser.revisionID, later]).size).toBe(4)
    const writes = await store.writes()
    expect(writes).toBeGreaterThan(0)
    await store.restart()
    expect(await store.head()).toBe(later)
    for (const [operationID, revision, status] of [
      [operation, selected, "committed"], ["other", other, "committed"], ["loser", loser, "conflict"],
    ] as const) {
      const { revisionID } = revision
      const parentRevision = operationID === "other" ? selected.revisionID : parent.revisionID
      expect(await store.lookup(operationID)).toEqual({ operationID, revisionID, parentRevision, status })
      expect(await store.read(revisionID)).toEqual({ revisionID, parentRevision, files })
    }
    expect((await store.read(later)).files).toEqual(files)
    expect(await store.read(parent.revisionID)).toEqual(parent)
    await expect(store.lookup("missing")).rejects.toThrow("Missing")
    expect(await store.edit(operation, parent.revisionID, [...files].reverse())).toEqual(selected)
    await expect(store.edit(operation, parent.revisionID, parent.files)).rejects.toThrow("different input")
    await expect(store.edit(operation, other.revisionID, files)).rejects.toThrow("different input")
    await expect(store.edit(operation, parent.revisionID, [{ ...files[0], mode: 0o644 }, files[1]])).rejects.toThrow("different input")
    expect(await store.writes()).toBe(writes)
  }), 20_000)

test("missing intermediate ancestry cannot turn a stored receipt into evidence of commitment or conflict", () =>
  fixture(async store => {
    const base = await store.seed(files)
    const selected = await store.edit(operation, base.revisionID, [files[0]])
    const loser = await store.edit("loser", base.revisionID, files)
    const middle = await store.advance()
    await store.advance()
    await store.restart()
    const before = await store.writes()
    for (const [operationID, revision] of [[operation, selected], ["loser", loser]] as const) {
      expect(await store.lookup(operationID, { withholdRevision: middle })).toEqual({
        operationID, revisionID: revision.revisionID, parentRevision: base.revisionID, status: "unknown",
      })
    }
    expect((await store.read(selected.revisionID)).files).toEqual([files[0]])
    expect((await store.lookup(operation)).status).toBe("committed")
    expect((await store.lookup("loser")).status).toBe("conflict")
    expect(await store.writes()).toBe(before)
  }), 20_000)

test("a retired receipt writer leaves the published edit pending and readable without repair", () =>
  fixture(async (store, root) => {
    const base = await store.seed(files)
    await expect(store.edit(operation, base.revisionID, [files[0]], () => false)).rejects.toThrow("owner retired")
    const selected = await store.head()
    expect(selected).not.toBe(base.revisionID)
    const middle = await store.advance()
    await store.advance()
    const writes = await store.writes()
    await store.restart()
    const ledger = await openStandaloneWorkspaceLedger(join(root, "objective-owner"))
    try {
      const pending = () => ledger.transaction(tx => tx.get("objective-edit:v1:" + operation))
      const before = await pending()
      expect(before).toMatchObject({ operationID: operation, revisionID: selected, status: "unknown" })
      expect((await store.lookup(operation, { withholdRevision: middle })).status).toBe("unknown")
      expect(await store.lookup(operation)).toEqual({
        operationID: operation, parentRevision: base.revisionID, revisionID: selected, status: "committed",
      })
      expect(await pending()).toEqual(before)
      expect(await store.writes()).toBe(writes)
    } finally { await ledger.close() }
  }), 20_000)

test("a replaced workspace turn cannot claim intent or publish through the old editor", () =>
  fixture(async store => {
    const base = await store.seed(files)
    const turn = { sessionID: "ses_original", turnID: "turn_original", operationID: operation }
    const original = await store.bindEdit(turn)
    const next = await store.bindEdit({ ...turn, sessionID: "ses_replacement" })
    const before = await store.writes()
    await expect(original.edit(base.revisionID, files)).rejects.toThrow("binding differs")
    expect(original.publications()).toBe(0)
    await expect(store.lookup(operation)).rejects.toThrow("Missing")
    expect(await store.writes()).toBe(before)
    await store.restart()
    await expect(next.edit(base.revisionID, files)).rejects.toThrow()
    expect(next.publications()).toBe(0)
    expect(await store.head()).toBe(base.revisionID)
  }), 20_000)
