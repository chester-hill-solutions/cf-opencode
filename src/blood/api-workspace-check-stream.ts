import { callJson, callOut, encodeText, wasm, writeBytesPair } from "./runtime.js"

export interface WorkspaceCheckStreamConstantsJson {
  format: string
  formatHeader: string
  digestHeader: string
  bytesHeader: string
  exportTimeoutMs: number
  suffix: string
  close: string
  maxLine: number
  maxHeaderLine: number
  wireBytes: number
  objectBytes: number
  maxBase64Length: number
}

export interface WorkspaceCheckStreamPlanJson {
  ok: boolean
  bytes: number
  headerLine: string
  objectSeparator: string
  lastObjectSeparator: string
  closeLine: string
  maxLine: number
}

export interface WorkspaceCheckStreamLineResult {
  ok: boolean
  action: "" | "start" | "object" | "end"
  error: "" | "utf8" | "json" | "invalid"
  context: "" | "header" | "object"
  header?: unknown
  object?: unknown
  comma?: boolean
  oid?: string
}

export interface WorkspaceCheckStreamGateJson {
  ok: boolean
}

export interface WorkspaceCheckStreamChunkJson {
  ok: boolean
  received: number
}

export interface WorkspaceCheckStreamLineDecisionJson {
  ok: boolean
  action: "" | "direct" | "buffer" | "flush"
  used: number
}

export const workspaceCheckStreamBackend = {
  workspaceCheckStreamConstants(): WorkspaceCheckStreamConstantsJson {
    return JSON.parse(callOut((out, outLength) => wasm.workspace_check_stream_constants(0, 0, out, outLength))) as WorkspaceCheckStreamConstantsJson
  },
  workspaceCheckStreamPlan(input: { header: unknown; canonicalBytes: number; objectCount: number }): WorkspaceCheckStreamPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_stream_plan(p, l, o, ol))
  },
  workspaceCheckStreamStart(input: { bytes: unknown }): WorkspaceCheckStreamGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_stream_start(p, l, o, ol))
  },
  workspaceCheckStreamAddLine(
    line: Uint8Array,
    previousOID: string,
    flags: number,
    commitLength: number,
  ): WorkspaceCheckStreamLineResult {
    const pair = writeBytesPair(line, encodeText(previousOID))
    const raw = callOut((out, outLength) => wasm.workspace_check_stream_add_line(
      pair.firstPointer, pair.firstLength,
      pair.secondPointer, pair.secondLength,
      flags, commitLength, out, outLength,
    ))
    return JSON.parse(raw) as WorkspaceCheckStreamLineResult
  },
  workspaceCheckStreamChunk(input: { received: number; chunkBytes: number; bytes: number }): WorkspaceCheckStreamChunkJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_stream_chunk(p, l, o, ol))
  },
  workspaceCheckStreamLine(input: { used: number; partBytes: number; complete: boolean }): WorkspaceCheckStreamLineDecisionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_stream_line(p, l, o, ol))
  },
  workspaceCheckStreamFlush(input: { received: number; bytes: number; used: number }): WorkspaceCheckStreamGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_stream_flush(p, l, o, ol))
  },
  workspaceCheckStreamFinishGate(input: { closed: boolean; headerPresent: boolean; treePresent: boolean }): WorkspaceCheckStreamGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_stream_finish_gate(p, l, o, ol))
  },
}
