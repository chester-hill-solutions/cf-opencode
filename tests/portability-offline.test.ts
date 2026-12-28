import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { auditBundle, auditLock, auditNative } from "../scripts/portability/licenses"
import { execute, fingerprint, verifyEvidence, verifyExecutable } from "../scripts/portability/offline"

const roots: string[] = []
const x64 = { platform: "linux", arch: "x64" }
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "portability-"))
  roots.push(root)
  return join(root, "fixture")
}

// Synthetic ELF header only. The real native executable runs separately in Linux CI.
function binary() {
  const path = fixture()
  const bytes = Buffer.alloc(128)
  bytes.set([0x7f, 69, 76, 70, 2, 1])
  bytes.writeUInt16LE(62, 18)
  writeFileSync(path, bytes)
  return { bytes, path }
}

test("absent or modified staged executable stops before launch", () => {
  expect(() => fingerprint(fixture(), x64)).toThrow("Missing staged executable")
  const { path, bytes } = binary()
  const receipt = fingerprint(path, x64)
  verifyExecutable(path, receipt, x64)
  bytes[100] = 42
  writeFileSync(path, bytes)
  expect(() => verifyExecutable(path, receipt, x64)).toThrow("digest mismatch")
})

test("an intact digest cannot pass the wrong OS or machine check", () => {
  const { path } = binary()
  const receipt = fingerprint(path, x64)
  for (const target of [{ ...x64, arch: "arm64" }, { ...x64, platform: "darwin" }]) {
    expect(() => verifyExecutable(path, receipt, target)).toThrow("Target mismatch")
  }
})

test("a failed storage subprocess reports the phase and recovery steps without raw child output", () => {
  const child = "console.error('synthetic stderr'); console.log('synthetic stdout'); process.exit(7)"
  for (const phase of ["write", "reopen"]) {
    const expected = phase + " failed. Check the staged executable, available storage capacity and directory permissions."
    expect(() => execute(phase, process.execPath, ["--no-install", "--no-env-file", "-e", child]))
      .toThrow(new Error(expected))
  }
})

test("a timeout terminates the child without replaying child output", () => {
  const child = "console.error('synthetic stderr'); Bun.sleepSync(5000)"
  expect(() => execute("reopen", process.execPath, ["--no-install", "--no-env-file", "-e", child], { timeout: 50 }))
    .toThrow(/^reopen timed out\. Inspect runner load and storage availability\.$/)
})

test("the parent rejects stale or one-sided receipts", () => {
  verifyEvidence('["current","current"]', "current")
  for (const result of ['["current","old"]', '["old","old"]', ""]) {
    expect(() => verifyEvidence(result, "current")).toThrow("Receipt and wake mismatch")
  }
})

test("a new transitive package or mismatch requires a license decision", () => {
  const pins = { fixture: "1" }
  auditLock(pins, { fixture: ["fixture@1"] })
  expect(() => auditLock(pins, { fixture: ["fixture@1"], extra: ["extra@2"] })).toThrow("Transitive")
  expect(() => auditLock(pins, { fixture: ["fixture@2"] })).toThrow("pin mismatch")
})

test("unknown compiled inputs, external packages and native libraries need review", () => {
  const path = fixture()
  const inputs = {
    "src/blood/api-job-descriptors.ts": { imports: [] },
    "src/blood/runtime.ts": { imports: [] },
    "blood/backend/aboiteau_backend.wasm": { imports: [] },
    "scripts/portability/offline-child.ts": { imports: [{ external: true, path: "unreviewed" }] },
    "scripts/standalone-conversation-storage.ts": { imports: [] },
    "scripts/standalone-ledger-migration.ts": { imports: [] },
    "scripts/standalone-ledger-owner.ts": { imports: [] },
    "scripts/standalone-ledger-schema.ts": { imports: [] },
    "scripts/standalone-session-wake-index.ts": { imports: [] },
    "scripts/standalone-state-lock.ts": { imports: [] },
    "scripts/standalone-workspace-ledger.ts": { imports: [] },
    "src/conversation/dispatcher.ts": { imports: [] },
    "src/conversation/job-descriptors.ts": { imports: [] },
    "src/conversation/job-policies.ts": { imports: [] },
  }
  writeFileSync(path, JSON.stringify({ inputs }))
  expect(() => auditBundle(path)).toThrow("External runtime dependency")
  writeFileSync(path, JSON.stringify({ inputs: { ...inputs, extra: { imports: [] } } }))
  expect(() => auditBundle(path)).toThrow("Storage graph changed")
  expect(() => auditNative("(NEEDED) Shared library: [libunknown.so]", "test")).toThrow("Unreviewed")
})
