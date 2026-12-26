import { readdir, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import {
  renderReceiptMarkdown, serializeReceipt, validateReceipt, type CleanupReceipt, type QualificationReceipt,
} from "./receipt"

function parseCleanup(value: unknown): CleanupReceipt | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const keys = ["attempted", "confirmed", "workerAbsent", "containerAppsAbsent", "d1Absent", "r2Absent"] as const
  if (!keys.every(key => typeof record[key] === "boolean")) return undefined
  return {
    attempted: record.attempted as boolean,
    confirmed: record.confirmed as boolean,
    workerAbsent: record.workerAbsent as boolean,
    containerAppsAbsent: record.containerAppsAbsent as boolean,
    d1Absent: record.d1Absent as boolean,
    r2Absent: record.r2Absent as boolean,
  }
}

export function patchReceiptCleanup(
  receipt: QualificationReceipt,
  cleanup: CleanupReceipt,
): QualificationReceipt {
  return { ...receipt, cleanup }
}

export async function finalizeReceipts(receiptDir: string, teardownPath: string): Promise<number> {
  const teardown = JSON.parse(await readFile(teardownPath, "utf8")) as { cleanup?: unknown }
  const cleanup = parseCleanup(teardown.cleanup)
  if (!cleanup) throw new Error("teardown_cleanup_missing")
  const names = (await readdir(receiptDir)).filter(name => /^g1-.+-deployed\.json$/.test(name)).sort()
  let updated = 0
  for (const name of names) {
    const path = resolve(receiptDir, name)
    const raw = JSON.parse(await readFile(path, "utf8")) as unknown
    const before = validateReceipt(raw)
    if (!before.ok) throw new Error(`invalid_receipt:${name}`)
    const receipt = patchReceiptCleanup(raw as QualificationReceipt, cleanup)
    const after = validateReceipt(receipt)
    if (!after.ok) throw new Error(`invalid_receipt_after_cleanup:${name}`)
    await writeFile(path, serializeReceipt(receipt), "utf8")
    const mdPath = path.replace(/\.json$/, ".md")
    await writeFile(mdPath, renderReceiptMarkdown(receipt), "utf8")
    updated += 1
  }
  return updated
}

if (import.meta.main) {
  try {
    const [receiptDir, teardownPath] = process.argv.slice(2)
    if (!receiptDir || !teardownPath) throw new Error("usage: finalize-receipts.ts <receipt-dir> <teardown-json>")
    const updated = await finalizeReceipts(receiptDir, teardownPath)
    console.log(JSON.stringify({ ok: true, updated }))
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: { code: error instanceof Error ? error.message : "finalize_failed" } }))
    process.exitCode = 1
  }
}
