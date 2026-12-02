import { describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { provisionImportScope, provisionManagedImportScope } from "../scripts/provision-import-scope"
import { parseManagedStowConfig, verifyManagedStowBinary } from "../scripts/importer-scope"

function fixture() {
  const parent = mkdtempSync(join(tmpdir(), "managed-import-scope-"))
  const target = join(parent, "scope")
  const selection = join(parent, "selection.json")
  const ready = join(parent, "ready.json")
  const binaryPath = join(parent, "stow-s3")
  writeFileSync(selection, JSON.stringify({ workspaceRepository: {
    repository: "https://github.com/fixture/private", baseBranch: "main", workingBranch: "aboiteau/import",
    schemaVersion: 1, bindingID: randomUUID(), status: "pending", baseCommit: null,
  } }), { mode: 0o600 })
  writeFileSync(ready, JSON.stringify({ protocolVersion: 1, mode: "local", backend: "filesystem",
    capabilities: { persistent: true, conditionalWrites: true }, endpoint: "http://127.0.0.1:1234",
    region: "local", accessKeyId: "fixture-key", secretAccessKey: "fixture-secret" }), { mode: 0o600 })
  writeFileSync(binaryPath, "fixture executable bytes\n", { mode: 0o700 })
  const binarySHA256 = createHash("sha256").update(readFileSync(binaryPath)).digest("hex")
  return { parent, target, selection, ready, binaryPath, binarySHA256, close: () => rmSync(parent, { recursive: true, force: true }) }
}

function managedArgs(f: ReturnType<typeof fixture>, overrides: Partial<Record<string, string>> = {}) {
  return [f.target, overrides.tenantID ?? "tenant-a", overrides.conversationID ?? "conversation-a",
    overrides.workspaceID ?? "workspace-a", overrides.bucket ?? "repo", f.selection,
    overrides.binaryPath ?? f.binaryPath, overrides.binarySHA256 ?? f.binarySHA256]
}

function legacyArgs(f: ReturnType<typeof fixture>) {
  return [f.target, "tenant-a", "conversation-a", "workspace-a", "repo", f.selection, f.ready]
}

describe("managed importer scope provisioning", () => {
  test("installs owner-only managed metadata and retries only the same pinned authority", () => {
    const f = fixture()
    try {
      expect(provisionManagedImportScope(managedArgs(f))).toBe("installed")
      const peer = readFileSync(join(f.target, "peer-token"), "utf8")
      expect(provisionManagedImportScope(managedArgs(f))).toBe("existing")
      expect(readFileSync(join(f.target, "peer-token"), "utf8")).toBe(peer)
      expect(JSON.parse(readFileSync(join(f.target, "managed-stow.json"), "utf8"))).toEqual({
        schemaVersion: 1, binaryPath: f.binaryPath, binarySHA256: f.binarySHA256,
      })
      expect(() => readFileSync(join(f.target, "stow-ready.json"))).toThrow()
      for (const name of ["scope.json", "managed-stow.json", "peer-token"]) {
        expect(statSync(join(f.target, name)).mode & 0o777).toBe(0o600)
      }
      expect(() => provisionManagedImportScope(managedArgs(f, { binarySHA256: "0".repeat(64) }))).toThrow()
      expect(() => provisionManagedImportScope(managedArgs(f, { workspaceID: "other" }))).toThrow()
    } finally { f.close() }
  })

  test("rejects bad digests, unsafe binaries and nonportable buckets before install", () => {
    const f = fixture()
    try {
      expect(() => parseManagedStowConfig({ schemaVersion: 1, binaryPath: f.binaryPath, binarySHA256: "A".repeat(64) })).toThrow()
      expect(() => provisionManagedImportScope(managedArgs(f, { binarySHA256: "not-a-digest" }))).toThrow()
      for (const bucket of ["ab", "Repo", "repo_bucket", "Bad/Bucket", "repo..bad", "127.0.0.1",
        "xn--test", "sthree-test", "amzn-s3-demo-test", "a".repeat(64)]) {
        expect(() => provisionManagedImportScope(managedArgs(f, { bucket }))).toThrow()
      }
      const wrongHash = { binaryPath: f.binaryPath, binarySHA256: "0".repeat(64) }
      expect(() => verifyManagedStowBinary(wrongHash)).toThrow()
      chmodSync(f.binaryPath, 0o777)
      expect(() => provisionManagedImportScope(managedArgs(f))).toThrow()
      expect(() => readFileSync(join(f.target, "scope.json"))).toThrow()
    } finally { f.close() }
  })

  test("refuses symlink endpoints and rechecks binary identity on retry", () => {
    const f = fixture()
    try {
      const link = join(f.parent, "stow-link")
      // The path is never executed; a symlink here is rejected before install.
      symlinkSync(f.binaryPath, link)
      expect(() => provisionManagedImportScope(managedArgs(f, { binaryPath: link }))).toThrow()
      expect(provisionManagedImportScope(managedArgs(f))).toBe("installed")
      writeFileSync(f.binaryPath, "replacement bytes\n", { mode: 0o700 })
      expect(() => provisionManagedImportScope(managedArgs(f))).toThrow()
    } finally { f.close() }
  })

  test("accepts DNS-compatible dotted names while excluding backend-only bucket spellings", () => {
    const f = fixture()
    try {
      expect(provisionManagedImportScope(managedArgs(f, { bucket: "repo.bucket-1" }))).toBe("installed")
      expect(JSON.parse(readFileSync(join(f.target, "scope.json"), "utf8")).bucket).toBe("repo.bucket-1")
    } finally { f.close() }
  })

  test("does not cross between managed and external Stow authority on retries", () => {
    const managed = fixture()
    const external = fixture()
    try {
      provisionManagedImportScope(managedArgs(managed))
      expect(() => provisionImportScope(legacyArgs(managed))).toThrow(/managed Stow authority/)
      expect(provisionImportScope(legacyArgs(external))).toBe("installed")
      expect(provisionImportScope(legacyArgs(external))).toBe("existing")
      expect(() => provisionManagedImportScope(managedArgs(external))).toThrow(/external Stow authority/)
    } finally {
      managed.close()
      external.close()
    }
  })
})
