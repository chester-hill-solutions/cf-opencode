import type { WorkspacePatchRevision } from "../../src/workspace-patch"
import { parseWorkspacePatch, WORKSPACE_PATCH_HEADER_MAX_BYTES } from "../shared/contracts/workspace-patch"
import { isHiddenPathCharacter } from "../shared/contracts/workspace-review-changes"

type Preview = { kind: "text"; code: string } | { kind: "empty" | "binary" | "unsafe" | "large" | "invalid" }

// The kit renders a node per line. Keep the preview bounded without ever slicing a patch.
const maxBytes = 128 * 1024
const maxLines = 1500

function unsafe(code: string) {
  for (const char of code) {
    if (char === "\n" || char === "\t" || char === "\r") continue
    if (isHiddenPathCharacter(char)) return true
  }
  return /\r(?!\n)|\p{Bidi_Control}/u.test(code)
}

/** Show only the complete Git text returned by the existing exact-revision export. */
export async function patchPreview(blob: Blob, repository: string, expected: WorkspacePatchRevision): Promise<Preview> {
  if (blob.size > maxBytes + WORKSPACE_PATCH_HEADER_MAX_BYTES) return { kind: "large" }
  let diff: Uint8Array<ArrayBuffer>
  try {
    const patch = parseWorkspacePatch(new Uint8Array(await blob.arrayBuffer()), repository)
    const { base, commit, tree } = patch.revision
    if (base !== expected.base || commit !== expected.commit || tree !== expected.tree) return { kind: "invalid" }
    diff = patch.diff
  } catch {
    return { kind: "invalid" }
  }
  if (!diff.byteLength) return { kind: "empty" }
  if (diff.byteLength > maxBytes) return { kind: "large" }
  return previewText(diff)
}

function previewText(diff: Uint8Array): Preview {
  let code: string
  try {
    code = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(diff)
  } catch {
    return { kind: "unsafe" }
  }
  if (!code.startsWith("diff --git ") || !code.endsWith("\n")) return { kind: "invalid" }
  if (code.includes("\nGIT binary patch\n") || /^Binary files .* differ$/m.test(code)) return { kind: "binary" }
  if (unsafe(code)) return { kind: "unsafe" }
  if (code.split("\n", maxLines + 2).length > maxLines + 1) return { kind: "large" }
  return { kind: "text", code }
}
