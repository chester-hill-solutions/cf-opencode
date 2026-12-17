import { abortNativeWorkspaceWriter, applyWorkspaceEdits, cancelUnissuedNativeWorkspaceWriter, createWorkspace, drainWorkspaceWriters, inspectNativeWorkspaceWriter, publishWorkspaceCheck, publishWorkspaceEditsWithWriter, readWorkspaceFile, readWorkspaceHead, readWorkspaceRevision, reconcileWorkspaceEdit, reserveNativeWorkspaceWriter, tryReserveNativeWorkspaceWriter } from "./workspace.mjs"
import { exportWorkspaceObjects, readWorkspaceCheckpoint, restoreWorkspaceObjects } from "./backup.mjs"

function fromWire(edit) {
  if (!Array.isArray(edit.data)) return edit
  if (!edit.data.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) throw new Error("invalid fixture bytes")
  return { ...edit, data: Uint8Array.from(edit.data) }
}

function isMissingObject(error) {
  return error?.status === 404 || error?.$metadata?.httpStatusCode === 404 ||
    error?.code === "not_found" || error?.code === "object_not_found" || error?.Code === "NoSuchKey"
}

/** JSON transport for the local comparison, identical for both Stow hosts. */
export async function workspacePhase(api, name, payload) {
  switch (name) {
    case "workspace-create":
      await api.create()
      return createWorkspace(api, payload.files.map(fromWire), payload.candidateRevisionID)
    case "workspace-edit":
      return applyWorkspaceEdits(api, payload.expected, payload.edits.map(fromWire), payload.candidate)
    case "workspace-publish-check":
      return publishWorkspaceCheck(api, payload)
    case "workspace-reserve-native-writer":
      return reserveNativeWorkspaceWriter(api, payload)
    case "workspace-try-native-writer":
      return tryReserveNativeWorkspaceWriter(api, payload)
    case "workspace-cancel-unissued-native-writer":
      return cancelUnissuedNativeWorkspaceWriter(api, payload)
    case "workspace-inspect-native-writer":
      return inspectNativeWorkspaceWriter(api, payload)
    case "workspace-publish-native-edits":
      return publishWorkspaceEditsWithWriter(api, { ...payload, edits: payload.edits.map(fromWire) })
    case "workspace-abort-native-writer":
      return abortNativeWorkspaceWriter(api, payload)
    case "workspace-drain-writers":
      return drainWorkspaceWriters(api)
    case "workspace-checkpoint":
      return readWorkspaceCheckpoint(api, payload.workspaceID)
    case "workspace-export":
      return exportWorkspaceObjects(api, payload.revisionID, payload.workspaceID)
    case "workspace-restore":
      return restoreWorkspaceObjects(api, payload.snapshot, payload.checkpoint)
    case "workspace-restore-interrupted": {
      let puts = 0
      const interrupted = {
        create: api.create,
        list: api.list,
        get: api.get,
        put: async (...args) => {
          if (++puts === 2) throw new Error("fixture interrupted restore before head publication")
          return api.put(...args)
        },
      }
      try {
        await restoreWorkspaceObjects(interrupted, payload.snapshot, payload.checkpoint)
        return { status: "unexpected_success", headPublished: true, attemptedPuts: puts }
      } catch {
        let headPublished = false
        try { await api.get("workspace/head"); headPublished = true }
        catch (error) {
          if (!isMissingObject(error)) return { status: "unknown", headPublished: "unknown", attemptedPuts: puts, writes: api.writeCount() }
        }
        return { status: "interrupted", headPublished, attemptedPuts: puts, writes: api.writeCount() }
      }
    }
    case "workspace-backup-advance": {
      await api.create()
      const base = await createWorkspace(api, [
        { path: "README.md", data: "before\n" },
        { path: "bin/tool", data: Uint8Array.from([0, 255, 1]), executable: true },
      ])
      const selected = await applyWorkspaceEdits(api, base.revisionID, [{ path: "README.md", data: "selected\n" }])
      if (selected.status !== "committed") throw new Error("backup fixture could not commit selected revision")
      let trigger = true
      let advanced
      const interleaved = {
        ...api,
        get: async key => {
          const value = await api.get(key)
          if (trigger && key === `workspace/revisions/${selected.revisionID}`) {
            trigger = false
            advanced = await applyWorkspaceEdits(api, selected.revisionID, [
              { path: "during-backup.txt", data: "live head advanced\n" },
            ])
          }
          return value
        },
      }
      const writesBeforeBackup = api.writeCount()
      const snapshot = await exportWorkspaceObjects(interleaved, selected.revisionID)
      const current = await readWorkspaceHead(api)
      if (advanced?.status !== "committed" || current.revisionID !== advanced.revisionID) {
        throw new Error("workspace did not advance during the immutable backup read")
      }
      const sourceWritesDuringBackup = api.writeCount() - writesBeforeBackup
      if (sourceWritesDuringBackup !== 3) throw new Error("backup wrote to the source beyond the concurrent editor's blob, manifest and head")
      return { snapshot, selectedRevision: selected.revisionID, advancedHead: current.revisionID, sourceWritesDuringBackup }
    }
    case "workspace-inspect":
      return { ...await reconcileWorkspaceEdit(api, payload), writes: api.writeCount() }
    case "workspace-head":
      return readWorkspaceHead(api)
    case "workspace-file": {
      const file = await readWorkspaceFile(api, payload.revisionID, payload.path)
      return {
        revisionID: payload.revisionID,
        file: file ? { ...file, data: Array.from(file.data) } : null,
      }
    }
    case "workspace-read": {
      const revision = await readWorkspaceRevision(api, payload.revisionID)
      return { ...revision, files: revision.files.map(file => ({ ...file, data: Array.from(file.data) })) }
    }
    default: throw new Error("unknown workspace operation")
  }
}
