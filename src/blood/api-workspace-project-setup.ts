import { callJson, wasm } from "./runtime.js"
import { encodeBloodUndefined } from "./stored-json.js"

export interface WorkspaceProjectSetupProfileJson {
  schemaVersion: 1
  source: {
    repository: string
    commit: string
    tree: string
    manifestSHA256: string
    lockfileSHA256: string
  }
  checker: {
    imageID: string
    platform: "linux/amd64"
    bunVersion: "1.4.5"
  }
  registry: string
  cache: { sha256: string; bytes: number }
}

export type ParseWorkspaceProjectSetupProfileResultJson =
  | { ok: true; error: ""; value: WorkspaceProjectSetupProfileJson }
  | { ok: false; error: string; value: null }

export interface WorkspaceProjectSetupPackageJson {
  name: string
  version: string
}

export type WorkspaceProjectSetupInputsResultJson =
  | { ok: true; error: ""; packages: WorkspaceProjectSetupPackageJson[] }
  | { ok: false; error: string; packages: WorkspaceProjectSetupPackageJson[] }

export interface WorkspaceProjectSetupInputsJson {
  registry: string
  expectedManifestSHA256: string | null
  expectedLockfileSHA256: string | null
  manifestBytes: number
  manifestUtf8Valid: boolean
  manifestDigest: string
  lockfileBytes: number
  lockfileUtf8Valid: boolean
  lockfileDigest: string
  manifest: unknown
  lockfile: unknown
}

export const workspaceProjectSetupBackend = {
  parseWorkspaceProjectSetupProfile(raw: unknown): ParseWorkspaceProjectSetupProfileResultJson {
    return callJson(encodeBloodUndefined(raw),
      (p, l, o, ol) => wasm.parse_workspace_project_setup_profile(p, l, o, ol))
  },
  workspaceProjectSetupInputs(input: WorkspaceProjectSetupInputsJson): WorkspaceProjectSetupInputsResultJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_inputs(p, l, o, ol))
  },
}
