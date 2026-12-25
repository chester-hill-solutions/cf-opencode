import { callJson, wasm } from "./runtime.js"

export interface WorkspacePreflightParseJson<T = unknown> {
  ok: boolean
  error: string
  value: T | null
}

export const workspacePreflightBackend = {
  parseWorkspacePreflight<T = unknown>(input: unknown): WorkspacePreflightParseJson<T> {
    return callJson(input, (p, l, o, ol) => wasm.workspace_preflight_parse(p, l, o, ol))
  },
}
