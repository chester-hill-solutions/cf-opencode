import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  parseWorkspaceProjectSetupProfile, workspaceProjectSetupInputs, WORKSPACE_PROJECT_SETUP_LIMITS,
} from "../src/workspace-project-setup"

const sha = (value: string) => createHash("sha256").update(value).digest("hex")
const integrity = "sha512-" + Buffer.alloc(64, 17).toString("base64")
const profile = (manifest: string, lockfile: string, overrides: Record<string, unknown> = {}) => parseWorkspaceProjectSetupProfile({
  schemaVersion: 1,
  source: { repository: "https://github.com/example/project", commit: "a".repeat(40), tree: "b".repeat(40), manifestSHA256: sha(manifest), lockfileSHA256: sha(lockfile) },
  checker: { imageID: "sha256:" + "c".repeat(64), platform: "linux/amd64", bunVersion: "1.4.5" },
  registry: "http://127.0.0.1:4873", cache: { sha256: "d".repeat(64), bytes: 1024 }, ...overrides,
})

function fixture(options: { dependency?: string; platform?: string; badIntegrity?: boolean; extraWorkspace?: boolean } = {}) {
  const manifest = JSON.stringify({ name: "real-project", version: "1.0.0", private: true, packageManager: "bun@1.4.5",
    scripts: { preinstall: "node project-script.js" }, trustedDependencies: ["alpha"], dependencies: { alpha: options.dependency ?? "^1.0.0" } })
  const workspaces: Record<string, unknown> = { "": { name: "different-lock-name", dependencies: { alpha: options.dependency ?? "^1.0.0" } } }
  if (options.extraWorkspace) workspaces.other = { dependencies: { hidden: "1.0.0" } }
  const os = options.platform === "darwin" ? "darwin" : "linux"
  const archive = (name: string, version: string) => `http://127.0.0.1:4873/${name}/-/${name}-${version}.tgz`
  const packages = {
    alpha: ["alpha@1.2.3", archive("alpha", "1.2.3"), { dependencies: { base: "^2.0.0" }, optionalDependencies: { "darwin-only": "1.0.0" }, os, cpu: "x64", libc: "glibc" }, options.badIntegrity ? "sha512-AAAA" : integrity],
    base: ["base@2.3.4", archive("base", "2.3.4"), {}, integrity],
    "darwin-only": ["darwin-only@1.0.0", archive("darwin-only", "1.0.0"), { os: "darwin", cpu: "x64", dependencies: { "foreign-child": "1.0.0" } }, integrity],
    "foreign-child": ["foreign-child@1.0.0", archive("foreign-child", "1.0.0"), {}, integrity],
    "musl-only": ["musl-only@1.0.0", archive("musl-only", "1.0.0"), { os: "linux", cpu: "x64", libc: "musl" }, integrity],
    "arm-only": ["arm-only@1.0.0", archive("arm-only", "1.0.0"), { os: "linux", cpu: "arm64" }, integrity],
  }
  const lockfile = JSON.stringify({ lockfileVersion: 2, configVersion: 1, workspaces, packages })
  return { manifest, lockfile, profile: profile(manifest, lockfile) }
}

describe("portable real-project offline setup input profile", () => {
  test("derives reachable Linux packages and omits compatible children of foreign optional branches", () => {
    const value = fixture()
    const result = workspaceProjectSetupInputs(value.profile, value.manifest, value.lockfile)
    expect(result.packages).toEqual([{ name: "alpha", version: "1.2.3" }, { name: "base", version: "2.3.4" }])
  })

  test("rejects source mismatch, invalid registry, platform drift and oversized cache profile", () => {
    const value = fixture()
    expect(() => workspaceProjectSetupInputs(value.profile, value.manifest + " ", value.lockfile)).toThrow()
    for (const profileOverride of [
      { registry: "https://registry.example.invalid" },
      { checker: { imageID: "sha256:" + "c".repeat(64), platform: "linux/arm64", bunVersion: "1.4.5" } },
      { cache: { sha256: "d".repeat(64), bytes: WORKSPACE_PROJECT_SETUP_LIMITS.cacheBytes + 1 } },
      { source: { ...value.profile.source, commit: "not-a-commit" } },
    ]) expect(() => profile(value.manifest, value.lockfile, profileOverride)).toThrow()
  })

  test("rejects path dependencies, overrides, multi-workspace locks and unsupported package locators", () => {
    const pathDependency = fixture({ dependency: "file:../local-package" })
    expect(() => workspaceProjectSetupInputs(profile(pathDependency.manifest, pathDependency.lockfile), pathDependency.manifest, pathDependency.lockfile)).toThrow()
    const withOverride = fixture()
    const overrideManifest = JSON.stringify({ dependencies: { alpha: "^1.0.0" }, overrides: { alpha: "file:../patched" } })
    const overrideProfile = profile(overrideManifest, withOverride.lockfile)
    expect(() => workspaceProjectSetupInputs(overrideProfile, overrideManifest, withOverride.lockfile)).toThrow()
    const multi = fixture({ extraWorkspace: true })
    expect(() => workspaceProjectSetupInputs(multi.profile, multi.manifest, multi.lockfile)).toThrow()
    const changed = JSON.parse(withOverride.lockfile) as { packages: Record<string, unknown[]> }
    const alpha = changed.packages.alpha
    if (!alpha) throw new Error("fixture alpha row missing")
    alpha[0] = "alpha@https://example.invalid/alpha.tgz"
    const lockfile = JSON.stringify(changed), p = profile(withOverride.manifest, lockfile)
    expect(() => workspaceProjectSetupInputs(p, withOverride.manifest, lockfile)).toThrow()
    alpha[0] = "alpha@1.2.3"
    alpha[1] = "https://registry.example.invalid/alpha/-/alpha-1.2.3.tgz"
    const wrongRegistry = JSON.stringify(changed), wrongRegistryProfile = profile(withOverride.manifest, wrongRegistry)
    expect(() => workspaceProjectSetupInputs(wrongRegistryProfile, withOverride.manifest, wrongRegistry)).toThrow()
  })

  test("rejects invalid integrity and incompatible required root package", () => {
    const invalidIntegrity = fixture({ badIntegrity: true })
    expect(() => workspaceProjectSetupInputs(invalidIntegrity.profile, invalidIntegrity.manifest, invalidIntegrity.lockfile)).toThrow()
    const incompatible = fixture({ platform: "darwin" })
    expect(() => workspaceProjectSetupInputs(incompatible.profile, incompatible.manifest, incompatible.lockfile)).toThrow()
  })
})
