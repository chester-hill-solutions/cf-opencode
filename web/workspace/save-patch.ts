import { workspacePatchFilename } from "../shared/contracts/workspace-patch"
import { saveDownload } from "./save-download"

export function savePatch(patch: Blob, commit: string): void {
  saveDownload(patch, workspacePatchFilename(commit))
}
