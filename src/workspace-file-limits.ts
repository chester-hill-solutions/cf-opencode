/**
 * File payload limits shared by the OpenCode tools and the standalone
 * workspace service. The UTF-16/UTF-8 size and validity decisions run in
 * blood/backend/workspace_file_limits.blood.
 */
import { baseBackend as backend } from "./blood/api-base"

export const WORKSPACE_TOOL_LIMITS = Object.freeze({
  maxReadBytes: 16 * 1024,
  maxEditFileBytes: backend.maxEditFileBytes(),
  maxEditBytes: 16 * 1024,
  maxEdits: 2,
  maxResponseBytes: 80 * 1024,
})

// JSON can encode one byte of text as a six-byte Unicode escape.
export const MAX_WORKSPACE_REQUEST_BYTES = 6 * WORKSPACE_TOOL_LIMITS.maxEditBytes + 8 * 1024

/** Encode JavaScript's UTF-16 code units as little-endian bytes for Blood. */
function codeUnits(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length * 2)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < text.length; i++) view.setUint16(i * 2, text.charCodeAt(i), true)
  return bytes
}

export function checkedEditText(text: unknown): { text: string; size: number } {
  if (typeof text !== "string") {
    throw new TypeError("workspace tool: edits must contain bounded UTF-8 text")
  }
  const size = backend.checkedEditText(codeUnits(text))
  if (size === -1) throw new TypeError("workspace tool: edits must contain bounded UTF-8 text")
  if (size === -2) throw new TypeError("workspace tool: edit contains invalid Unicode")
  if (size === -3) throw new TypeError("workspace tool: file edit exceeds the input limit")
  return { text, size }
}
