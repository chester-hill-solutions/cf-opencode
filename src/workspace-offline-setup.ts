import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { checkerBackend as backend } from "./blood/api-snapshot-graph"
import type { VerifiedWorkspaceCheckSnapshot } from "./workspace-check-snapshot"

export const WORKSPACE_OFFLINE_SETUP_PROFILE = "bun-offline-fixture-v1" as const
export const WORKSPACE_OFFLINE_SETUP_ARGV = ["aboiteau-setup-fixture-v1"] as const
export const WORKSPACE_OFFLINE_SETUP_BUN_VERSION = "1.4.5" as const
export const WORKSPACE_OFFLINE_SETUP_ARTIFACT = "runtime/check/setup-fixture/setup-fixture-1.0.0.tgz" as const
export const WORKSPACE_OFFLINE_SETUP_ARTIFACT_SHA256 = "34764cce2dd5f7359bf43b23d9538b38091a23430a5daecd149ff4bf8ac8476a" as const
export const WORKSPACE_OFFLINE_SETUP_ARTIFACT_BYTES = 280 as const
export const WORKSPACE_OFFLINE_SETUP_MANIFEST = "{\"name\":\"aboiteau-offline-fixture\",\"version\":\"1.0.0\",\"private\":true,\"packageManager\":\"bun@1.4.5\",\"scripts\":{},\"dependencies\":{\"@aboiteau/setup-fixture\":\"file:./.aboiteau-setup/setup-fixture-1.0.0.tgz\"}}\n" as const
export const WORKSPACE_OFFLINE_SETUP_LOCKFILE = `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "aboiteau-offline-fixture",
      "dependencies": {
        "@aboiteau/setup-fixture": "file:./.aboiteau-setup/setup-fixture-1.0.0.tgz",
      },
    },
  },
  "packages": {
    "@aboiteau/setup-fixture": ["@aboiteau/setup-fixture@./.aboiteau-setup/setup-fixture-1.0.0.tgz", {}, "sha512-XBmTqSTFqrHoxI6TO8ZZilNh+iVr1ZGfFmWNi7vavvR8nEnzweWgTlEAZrdV3+IFVxq9Iy+bsPHGmAcF3tCihg=="],
  }
}
` as const

export class WorkspaceOfflineSetupInputError extends Error {
  readonly code = "INVALID_WORKSPACE_OFFLINE_SETUP_INPUT"
  constructor() { super("Committed workspace does not match the pinned offline setup fixture."); this.name = "WorkspaceOfflineSetupInputError" }
}

export interface WorkspaceOfflineSetupInputs {
  manifest: Uint8Array
  lockfile: Uint8Array
  manifestSHA256: string
  lockfileSHA256: string
}

const encoder = new TextEncoder()
const invalid = (): never => { throw new WorkspaceOfflineSetupInputError() }
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

export function isWorkspaceOfflineSetup(argv: readonly string[]): boolean {
  return backend.isWorkspaceOfflineSetup(argv)
}

function validEncoding(value: unknown): value is string {
  return backend.workspaceOfflineFileGate("encoded", typeof value === "string", typeof value === "string" ? value.length : 0)
}

function exactFile(snapshot: Pick<VerifiedWorkspaceCheckSnapshot, "files" | "symlinks">, path: string, expected: string): Uint8Array {
  const entries = snapshot.files.filter(file => file.path === path)
  const gate = backend.workspaceOfflineFileGate
  if (!gate("count", entries.length)) return invalid()
  if (!gate("regular", entries[0]?.mode === "100644")) return invalid()
  if (!gate("symlink", !!snapshot.symlinks.some(link => link.path === path))) return invalid()
  const encoded = entries[0]?.contentBase64
  if (!validEncoding(encoded)) return invalid()
  const bytes = Buffer.from(encoded, "base64")
  if (!gate("canonical", bytes.toString("base64") === encoded)) return invalid()
  if (!gate("pinned", bytes.equals(Buffer.from(expected, "utf8")))) return invalid()
  return new Uint8Array(bytes)
}

export async function workspaceOfflineSetupInputs(snapshot: Pick<VerifiedWorkspaceCheckSnapshot, "files" | "symlinks">): Promise<WorkspaceOfflineSetupInputs> {
  const manifest = exactFile(snapshot, "package.json", WORKSPACE_OFFLINE_SETUP_MANIFEST)
  const lockfile = exactFile(snapshot, "bun.lock", WORKSPACE_OFFLINE_SETUP_LOCKFILE)
  return { manifest, lockfile, manifestSHA256: digest(manifest), lockfileSHA256: digest(lockfile) }
}

export function workspaceOfflineSetupFixtureFiles() {
  return [
    { path: "package.json", mode: "100644" as const, contentBase64: Buffer.from(encoder.encode(WORKSPACE_OFFLINE_SETUP_MANIFEST)).toString("base64") },
    { path: "bun.lock", mode: "100644" as const, contentBase64: Buffer.from(encoder.encode(WORKSPACE_OFFLINE_SETUP_LOCKFILE)).toString("base64") },
  ]
}
