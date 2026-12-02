/**
 * The standalone credential audit.
 *
 * The Settings Durable Object keeps its audit records in storage; a
 * standalone host appends one JSON line per attempt beside the local vault.
 * Both record the same safe fields: provider, method, pathname, status and
 * duration, never a query string, header, body or credential value.
 *
 * The file is 0600 and rotates at 256 KiB, keeping the most recent 200 lines,
 * so a long-running host cannot fill the disk with audit records.
 */

import { appendFileSync, chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { CredentialAudit, CredentialAuditEvent } from "../../../src/credential-broker.ts"

const FILE = "credential-audit.jsonl"
const MAX_BYTES = 256 * 1024
const KEEP_LINES = 200

function rotate(file: string): void {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean)
  writeFileSync(file, lines.slice(-KEEP_LINES).join("\n") + "\n", { mode: 0o600 })
}

/** An audit sink for one standalone vault directory. It never throws. */
export function credentialAuditLog(directory: string): CredentialAudit {
  const file = join(directory, FILE)
  return (event: CredentialAuditEvent): void => {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES) rotate(file)
      appendFileSync(file, JSON.stringify(event) + "\n", { mode: 0o600 })
      chmodSync(file, 0o600)
    } catch {
      // An audit sink must never block or fail a credential call.
    }
  }
}
