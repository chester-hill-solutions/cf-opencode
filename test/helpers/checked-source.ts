import { workspaceCheckObjectOID } from "../../src/workspace-check-snapshot"

const encoder = new TextEncoder()
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))

export async function checkedSource(content: string) {
  const blob = encoder.encode(content), blobOID = await workspaceCheckObjectOID("blob", blob, "SHA-1")
  const prefix = encoder.encode("100644 file.txt\0"), tree = new Uint8Array(prefix.length + 20)
  const objectBytes = blobOID.match(/../g)
  if (!objectBytes) throw new Error("Fixture blob ID is invalid")
  tree.set(prefix); tree.set(Uint8Array.from(objectBytes, value => parseInt(value, 16)), prefix.length)
  const treeOID = await workspaceCheckObjectOID("tree", tree, "SHA-1")
  const commit = encoder.encode(`tree ${treeOID}\nauthor Fixture <f@example.invalid> 1 +0000\ncommitter Fixture <f@example.invalid> 1 +0000\n\nfixture\n`)
  const commitOID = await workspaceCheckObjectOID("commit", commit, "SHA-1")
  return { schemaVersion: 1, mode: "committed_only", worktreeChanges: "unverified", commit: commitOID, tree: treeOID,
    objects: [{ oid: commitOID, type: "commit", contentBase64: b64(commit) }, { oid: treeOID, type: "tree", contentBase64: b64(tree) }, { oid: blobOID, type: "blob", contentBase64: b64(blob) }] }
}
