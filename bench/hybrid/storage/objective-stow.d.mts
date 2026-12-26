import type { WorkspaceOwnershipTurn } from "../../../scripts/standalone-workspace-ownership"
export type File = { path: string; mode: number; data: Uint8Array }
export type Revision = { revisionID: string; parentRevision: string | null; files: File[] }
export type Outcome = {
  operationID: string
  parentRevision: string
  revisionID: string
  status: "committed" | "conflict" | "unknown"
}
export function verifyObjectiveStoreOwner(root: string, storeID: string): Promise<void>
export function openObjectiveReader(root: string, storeID?: string): Promise<Pick<
  Awaited<ReturnType<typeof openObjectiveStow>>, "lookup" | "read" | "head" | "writes" | "close"
>>
export function openObjectiveStow(root: string, storeID?: string): Promise<{
  bindEdit(turn: WorkspaceOwnershipTurn): Promise<{
    readonly operationID: string
    generation: number
    publications(): number
    edit(parent: string, files: File[], receiptCurrent?: () => boolean): Promise<Revision>
  }>
  seed(files: File[]): Promise<Revision>
  edit(operationID: string, parentRevision: string, files: File[], receiptCurrent?: () => boolean): Promise<Revision>
  advance(): Promise<string>
  head(): Promise<string>
  restart(): Promise<void>
  read(revisionID: string): Promise<Revision>
  lookup(operationID: string, fault?: { withholdRevision: string }): Promise<Outcome>
  writes(): Promise<number>
  backup(workspaceID: string): Promise<{
    checkpoint: { workspaceID: string; revisionID: string; sha256: string }
    snapshot: unknown
  }>
  close(): Promise<void>
}>
