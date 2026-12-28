import { randomUUID } from "node:crypto"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { workspaceCheckObjectOID, type WorkspaceCheckGitObject, type WorkspaceCheckSnapshot } from "../src/workspace-check-snapshot"

const bytes = (value: string) => new TextEncoder().encode(value)
export const binding = (baseCommit: string): WorkspaceRepositoryReceipt => ({ schemaVersion: 1, bindingID: randomUUID(), repository: "https://github.com/example/snapshot", baseBranch: "main", workingBranch: "aboiteau/check", status: "bound", baseCommit })

export async function graph(entries: Array<{ name: string | Uint8Array; content: string | Uint8Array; mode?: string }>, algorithm: "SHA-1" | "SHA-256" = "SHA-1"): Promise<WorkspaceCheckSnapshot> {
  const objects = new Map<string, WorkspaceCheckGitObject>()
  const store = async (type: WorkspaceCheckGitObject["type"], content: Uint8Array) => {
    const oid = await workspaceCheckObjectOID(type, content, algorithm)
    objects.set(oid, { oid, type, contentBase64: Buffer.from(content).toString("base64") })
    return oid
  }
  const parts: Buffer[] = []
  for (const entry of entries) {
    const id = await store("blob", typeof entry.content === "string" ? bytes(entry.content) : entry.content)
    parts.push(Buffer.from(`${entry.mode ?? "100644"} `), Buffer.from(entry.name), Buffer.from([0]), Buffer.from(id, "hex"))
  }
  const tree = await store("tree", Buffer.concat(parts))
  const commit = await store("commit", bytes(`tree ${tree}\nauthor Fixture <fixture@example.invalid> 0 +0000\ncommitter Fixture <fixture@example.invalid> 0 +0000\n\nfixture\n`))
  return { schemaVersion: 1, mode: "committed_only", worktreeChanges: "unverified", workspaceRepository: binding(commit), commit, tree, objects: [...objects.values()] }
}
