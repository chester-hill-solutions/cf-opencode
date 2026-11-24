import { workspacePatchFilename } from "../../src/workspace-patch"

export function savePatch(patch: Blob, commit: string): void {
  const url = URL.createObjectURL(patch)
  const link = document.createElement("a")
  link.href = url
  link.download = workspacePatchFilename(commit)
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
}
