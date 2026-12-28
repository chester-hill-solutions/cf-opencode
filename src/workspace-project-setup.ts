import { createHash } from "node:crypto"
import { workspaceProjectSetupBackend as backend } from "./blood/api-workspace-project-setup"

export interface WorkspaceProjectSetupProfile {
  schemaVersion: 1
  source: WorkspaceProjectSetupSource
  checker: WorkspaceProjectSetupChecker
  registry: string
  cache: WorkspaceProjectSetupCache
}
export interface WorkspaceProjectSetupSource {
  repository: string
  commit: string
  tree: string
  manifestSHA256: string
  lockfileSHA256: string
}
export interface WorkspaceProjectSetupChecker {
  imageID: string
  platform: "linux/amd64"
  bunVersion: "1.4.5"
}
export interface WorkspaceProjectSetupCache { sha256: string; bytes: number }
export interface WorkspaceProjectSetupPackage { name: string; version: string }
export interface WorkspaceProjectSetupInput { packages: WorkspaceProjectSetupPackage[] }

export const WORKSPACE_PROJECT_SETUP_GUEST_EXIT = {
  frame: 120,
  runtime: 121,
  cache_unpack: 122,
  frozen_install: 123,
  verify_outputs: 124,
} as const
export type WorkspaceProjectSetupGuestFailureStage = keyof typeof WORKSPACE_PROJECT_SETUP_GUEST_EXIT

export const WORKSPACE_PROJECT_SETUP_LIMITS = {
  manifestBytes: 64 * 1024,
  lockfileBytes: 256 * 1024,
  packages: 256,
  cacheBytes: 384 * 1024 * 1024,
} as const

const inputError = () => new Error("Committed project setup profile or dependency graph is unsupported.")

function parseJSONC(text: string): unknown {
  try {
    const runtime = (globalThis as typeof globalThis & { Bun?: { JSONC: { parse(source: string): unknown } } }).Bun
    if (!runtime?.JSONC?.parse) throw inputError()
    return runtime.JSONC.parse(text)
  } catch { throw inputError() }
}

function prepareText(text: string, digest: boolean): { bytes: number; utf8Valid: boolean; digest: string } {
  if (typeof text !== "string") throw inputError()
  const encoded = new TextEncoder().encode(text)
  const utf8Valid = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(encoded) === text
  return {
    bytes: encoded.byteLength,
    utf8Valid,
    digest: digest ? createHash("sha256").update(encoded).digest("hex") : "",
  }
}

export function parseWorkspaceProjectSetupProfile(raw: unknown): WorkspaceProjectSetupProfile {
  const result = backend.parseWorkspaceProjectSetupProfile(raw)
  if (!result.ok) throw new Error(result.error)
  return result.value
}

/** Validate only the pinned root inputs and derive the portable Linux cache install set. */
export function workspaceProjectSetupInputs(profileValue: WorkspaceProjectSetupProfile, manifestText: string, lockfileText: string): WorkspaceProjectSetupInput {
  const profile = parseWorkspaceProjectSetupProfile(profileValue)
  return projectSetupInputs(profile.registry,
    { manifest: profile.source.manifestSHA256, lockfile: profile.source.lockfileSHA256 },
    manifestText, lockfileText)
}

/** Validate pinned project inputs against a trusted registry without requiring image/cache profile fields. */
export function workspaceProjectSetupInputsForRegistry(registry: string, manifestText: string, lockfileText: string): WorkspaceProjectSetupInput {
  if (typeof registry !== "string") throw inputError()
  return projectSetupInputs(registry, null, manifestText, lockfileText)
}

interface WorkspaceProjectSetupExpectedDigests { manifest: string; lockfile: string }

function projectSetupInputs(
  registry: string,
  expected: WorkspaceProjectSetupExpectedDigests | null,
  manifestText: string,
  lockfileText: string,
): WorkspaceProjectSetupInput {
  const manifest = prepareText(manifestText, expected !== null)
  const lockfile = prepareText(lockfileText, expected !== null)
  const manifestValue = parseJSONC(manifestText), lockfileValue = parseJSONC(lockfileText)
  const result = backend.workspaceProjectSetupInputs({
    registry,
    expectedManifestSHA256: expected?.manifest ?? null,
    expectedLockfileSHA256: expected?.lockfile ?? null,
    manifestBytes: manifest.bytes,
    manifestUtf8Valid: manifest.utf8Valid,
    manifestDigest: manifest.digest,
    lockfileBytes: lockfile.bytes,
    lockfileUtf8Valid: lockfile.utf8Valid,
    lockfileDigest: lockfile.digest,
    manifest: manifestValue,
    lockfile: lockfileValue,
  })
  if (!result.ok) throw inputError()
  return { packages: result.packages.map(({ name, version }) => ({ name, version })) }
}
