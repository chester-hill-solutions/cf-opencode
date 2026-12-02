// A fresh Bun process executes the actual private service handler for each attempt.
import { createWorkspaceRepositoryImportHandler } from "../../../workspace-repository-import-service"
import type { WorkspaceRepositoryImportScope } from "../../../workspace-repository-import-service"
import { loopbackGitRunner } from "./repository-import-transport"
import { executeRepositoryAction } from "../../../workspace-repository"

interface Packet {
  scope: Omit<WorkspaceRepositoryImportScope, "githubToken" | "perform">
  tenantID: string
  conversationID: string
  gitURL: string
  gitToken: string
  peerToken: string
  authorization: string
  body: string
}

const packet: Packet = JSON.parse(await Bun.stdin.text())
const clone = loopbackGitRunner(packet.gitURL, packet.scope.binding.repository)

let credentialLookups = 0
const handler = createWorkspaceRepositoryImportHandler({ peerToken: packet.peerToken, scopes: {
  async resolve(identity) {
    if (!packet.scope || identity.tenantID !== packet.tenantID || identity.conversationID !== packet.conversationID) return undefined
    return { ...packet.scope,
      githubToken: () => { credentialLookups++; return packet.gitToken },
      perform: action => action.action === "clone" ? executeRepositoryAction(action, clone) : executeRepositoryAction(action),
    }
  },
} })
const result = await handler(new Request("http://localhost/workspace/repository/import", {
  method: "POST", headers: { "content-type": "application/json", authorization: packet.authorization }, body: packet.body,
}))
process.stdout.write(JSON.stringify({ status: result.status, body: await result.text(), pid: process.pid, credentialLookups }))
