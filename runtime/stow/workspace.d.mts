export const WRITER_UUID: RegExp

export interface WorkspaceObjectAPI {
  get(key: string): Promise<{ data: Uint8Array; etag: string }>
  put(key: string, value: Uint8Array, options: {
    ifNoneMatch?: string
    ifMatch?: string
    contentType?: string
  }): Promise<void>
}

export interface WorkspaceInitialFile {
  path: string
  data: Uint8Array
  executable?: boolean
}

export type WorkspaceCreateResult =
  | { status: "committed"; revisionID: string; parentRevision: null }
  | { status: "conflict"; candidateRevision: string; parentRevision: null; headRevision: string }
  | { status: "unknown"; candidateRevision: string; parentRevision: null; headRevision: string }

export interface WorkspaceRevisionFile {
  path: string
  data: Uint8Array
  executable: boolean
  mode: number
}

export interface WorkspaceRevision {
  revisionID: string
  parentRevision: string | null
  createdAt: number
  checkSHA256?: string
  files: WorkspaceRevisionFile[]
}

export function createWorkspace(
  api: WorkspaceObjectAPI,
  initialFiles?: WorkspaceInitialFile[],
  candidateRevisionID?: string,
): Promise<WorkspaceCreateResult>

/** Exclusive managed-host startup only. Never grant the raw client to a worker. */
export function acquireWorkspacePublisher(api: WorkspaceObjectAPI): Promise<WorkspaceObjectAPI>

export function readWorkspaceHead(api: WorkspaceObjectAPI): Promise<{ revisionID: string }>

export function readWorkspaceRevision(api: WorkspaceObjectAPI, revisionID: string): Promise<WorkspaceRevision>

export function readWorkspaceFile(api: WorkspaceObjectAPI, revisionID: string, path: string): Promise<WorkspaceRevisionFile | undefined>
export function applyWorkspaceEdits(api: WorkspaceObjectAPI, expected: string,
  edits: Array<{ path: string; data: string; executable?: boolean }>, revisionID: string): Promise<object>
export function reconcileWorkspaceEdit(api: WorkspaceObjectAPI,
  identity: { revisionID: string; parentRevision: string }): Promise<object>
