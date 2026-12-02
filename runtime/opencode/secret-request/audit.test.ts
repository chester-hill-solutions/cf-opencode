import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CredentialAuditEvent } from "../../../src/credential-broker.ts"
import { credentialAuditLog } from "./audit.ts"

function event(index: number, path = "/domains"): CredentialAuditEvent {
  return {
    at: new Date(1_800_000_000_000 + index).toISOString(),
    provider: "resend",
    method: "GET",
    path,
    status: 200,
    durationMs: index,
    outcome: "ok",
  }
}

describe("standalone credential audit", () => {
  test("appends one private JSON line per attempt", () => {
    const directory = mkdtempSync(join(tmpdir(), "credential-audit-"))
    const log = credentialAuditLog(directory)
    log(event(1))
    log(event(2, "/emails/abc"))
    const file = join(directory, "credential-audit.jsonl")
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const lines = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as CredentialAuditEvent)
    expect(lines).toEqual([event(1), event(2, "/emails/abc")])
  })

  test("rotates at the size cap and keeps the newest lines", () => {
    const directory = mkdtempSync(join(tmpdir(), "credential-audit-"))
    const log = credentialAuditLog(directory)
    const path = "/" + "a".repeat(1_000)
    for (let index = 0; index < 400; index += 1) log(event(index, path))
    const file = join(directory, "credential-audit.jsonl")
    const lines = readFileSync(file, "utf8").trim().split("\n")
    expect(lines.length).toBeLessThanOrEqual(260)
    expect(statSync(file).size).toBeLessThan(300 * 1024)
    const last = lines.at(-1) ?? ""
    expect(JSON.parse(last) as CredentialAuditEvent).toMatchObject({ durationMs: 399 })
  })

  test("never throws when the sink is unavailable", () => {
    const directory = mkdtempSync(join(tmpdir(), "credential-audit-"))
    const blocked = join(directory, "not-a-directory")
    writeFileSync(blocked, "x")
    expect(() => credentialAuditLog(blocked)(event(1))).not.toThrow()
  })
})
