import { describe, expect, test } from "bun:test"
import { createWorkspaceRepositoryImportHandler, type WorkspaceRepositoryImportScope } from "../workspace-repository-import-service"
import type { WorkspaceRepositoryBinding } from "../src/workspace-repository"

const token = "private-import-peer-secret"
const binding: WorkspaceRepositoryBinding = {
  schemaVersion: 1,
  bindingID: "11111111-1111-4111-8111-111111111111",
  repository: "https://github.com/example/project",
  baseBranch: "main",
  workingBranch: "agent/work",
  status: "pending",
  baseCommit: null,
}

function post(body: unknown, authorization = `Bearer ${token}`): Request {
  return new Request("http://workspace-importer/workspace/repository/import", {
    method: "POST", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify(body),
  })
}

describe("private repository import service boundary", () => {
  test("authenticates the private peer before resolving a tenant scope", async () => {
    let resolutions = 0
    const handler = createWorkspaceRepositoryImportHandler({
      peerToken: token,
      scopes: { resolve: async () => { resolutions++; return undefined } },
    })
    const response = await handler(post({ schemaVersion: 1, tenantID: "tenant-a", conversationID: "conversation-a", binding }, "Bearer wrong"))
    expect(response.status).toBe(401)
    expect(resolutions).toBe(0)
  })

  test("rejects caller-selected paths and unknown tenant or Conversation scopes", async () => {
    let resolutions = 0
    const handler = createWorkspaceRepositoryImportHandler({
      peerToken: token,
      scopes: { resolve: async () => { resolutions++; return undefined } },
    })
    const extra = await handler(post({ schemaVersion: 1, tenantID: "tenant-a", conversationID: "conversation-a", binding, workspace: "/tmp/attacker" }))
    expect(extra.status).toBe(400)
    expect(resolutions).toBe(0)

    const missing = await handler(post({ schemaVersion: 1, tenantID: "tenant-a", conversationID: "conversation-a", binding }))
    expect(missing.status).toBe(404)
    expect(resolutions).toBe(1)
  })

  test("refuses a binding outside the resolver-selected scope before any host or Stow operation", async () => {
    let tokenReads = 0
    const scope: WorkspaceRepositoryImportScope = {
      workspace: "/private/workspaces/tenant-a/conversation-a",
      stateRoot: "/private/state/tenant-a/conversation-a",
      runDir: "/private/run/tenant-a/conversation-a",
      readiness: {
        version: 1, workspace_id: "workspace-a", root: "/private/workspaces/tenant-a/conversation-a",
        working_directory: "/private/workspaces/tenant-a/conversation-a", registry_dir: "/private/registry/a",
        bucket: "workspace-a", endpoint: "http://127.0.0.1:9000", region: "local",
        access_key_id: "fixture-access", secret_access_key: "fixture-secret",
      },
      binding,
      githubToken: () => { tokenReads++; return "server-side-github-token" },
    }
    let resolutions = 0
    const handler = createWorkspaceRepositoryImportHandler({
      peerToken: token,
      scopes: { resolve: async () => { resolutions++; return scope } },
    })
    const altered = { ...binding, bindingID: "22222222-2222-4222-8222-222222222222" }
    const response = await handler(post({ schemaVersion: 1, tenantID: "tenant-a", conversationID: "conversation-a", binding: altered }))
    expect(response.status).toBe(404)
    expect(resolutions).toBe(1)
    expect(tokenReads).toBe(0)
  })

  test("reports an operational failure as unknown and does not read clone credentials", async () => {
    let tokenReads = 0
    const scope: WorkspaceRepositoryImportScope = {
      workspace: "/private/workspaces/tenant-a/conversation-a",
      stateRoot: "/private/state/tenant-a/conversation-a",
      runDir: "/private/run/tenant-a/conversation-a",
      readiness: {
        version: 1, workspace_id: "import-fixture", root: "/private/workspaces/tenant-a/conversation-a",
        working_directory: "/private/workspaces/tenant-a/conversation-a", registry_dir: "/private/registry/a",
        bucket: "workspace-a", endpoint: "http://127.0.0.1:9000", region: "local",
        access_key_id: "fixture-access", secret_access_key: "fixture-secret",
      },
      binding,
      githubToken: () => { tokenReads++; return "server-side-github-token" },
    }
    const handler = createWorkspaceRepositoryImportHandler({
      peerToken: token,
      scopes: { resolve: async () => scope },
    })
    const response = await handler(post({ schemaVersion: 1, tenantID: "tenant-a", conversationID: "conversation-a", binding }))
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ code: "WORKSPACE_REPOSITORY_IMPORT_UNKNOWN" })
    expect(tokenReads).toBe(0)
  })
})
