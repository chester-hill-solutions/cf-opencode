import { expect } from "vitest"
import { applyWorkspaceEdits, createWorkspace, readWorkspaceHead, readWorkspaceRevision } from "../../runtime/stow/workspace.mjs"
import { workspaceObjects } from "./hybrid-object-store"
import { StowWorkspaceCheckSource } from "../../src/stow-workspace-check-source"
import { parseWorkspaceRepositoryReceipt } from "../../src/workspace-repository"
import { buildWorkspaceRevisionSnapshot } from "../../src/workspace-revision-snapshot"

export async function workspace(extraFiles: Array<{ path: string; data: string }> = []) {
  const conversationID = crypto.randomUUID()
  const objects = workspaceObjects(`hybrid-test/${conversationID}/`)
  let writes = 0
  const api: typeof objects = {
    ...objects,
    put(...args) {
      writes++
      return objects.put(...args)
    },
  }
  const revisionID = crypto.randomUUID(), inputRevision = crypto.randomUUID()
  const imported = parseWorkspaceRepositoryReceipt({ schemaVersion: 1, repository: "https://github.com/example/hybrid",
    baseBranch: "main", workingBranch: "work/hybrid", bindingID: crypto.randomUUID(), status: "bound", baseCommit: "a".repeat(40) })
  const path = "input.txt", data = new TextEncoder().encode("imported")
  const files = [{ path, data, mode: 0o644 }, ...extraFiles.map(file => ({
    path: file.path, data: new TextEncoder().encode(file.data), mode: 0o644,
  }))]
  const root = await buildWorkspaceRevisionSnapshot(imported, imported.baseCommit, revisionID, files)
  const binding = { ...imported, baseCommit: root.commit }
  const snapshot = { ...root, workspaceRepository: binding }
  expect(await createWorkspace(api, files.map(({ path, data }) => ({ path, data })), revisionID)).toMatchObject({ status: "committed" })
  expect(await applyWorkspaceEdits(api, revisionID, [{ path, data: "edited" }], inputRevision)).toMatchObject({ status: "committed" })
  const checkSource = (objects: typeof api) => new StowWorkspaceCheckSource({
    base: async () => ({ revisionID, snapshot }),
    head: async () => (await readWorkspaceHead(objects)).revisionID,
    read: async id => {
      const revision = await readWorkspaceRevision(objects, id)
      return { ...revision, files: revision.files.map(({ path, mode, data }) => ({ path, mode, data })) }
    },
  })
  return { conversationID, api, checkSource, source: checkSource(api), binding, inputRevision, writes: () => writes, collectorID: crypto.randomUUID(), operations: new Array<string>() }
}

export type Workspace = Awaited<ReturnType<typeof workspace>>
