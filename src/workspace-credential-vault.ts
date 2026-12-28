import { workspaceCredentialVaultBackend as backend } from "./blood/api-workspace-credential-vault"
import { sha256Hex } from "./control-auth"
import type { Env } from "./env"
import { logEvent } from "./log"
import { parseConversationKey } from "./tenancy"
import { accountVault, workspaceID } from "./vault"
import { readWorkspaceStatus, resolveWorkspaceStatus, SLACK_ACTOR_ID,
  workspaceStatusConnections, workspaceStatusProviders, type WorkspaceStatusConnection, type WorkspaceStatusResult } from "./workspace-access"

export interface WorkspaceCredentialOwner {
  namespace: string
  team: string
  user: string
}

export type SavedWorkspaceStatus = WorkspaceStatusResult | { kind: "missing" }

export function workspaceCredentialOwner(env: Env, conversation: string | undefined, actor: { team: string; user: string }): WorkspaceCredentialOwner {
  const agent = parseConversationKey(conversation)
  return {
    namespace: agent ? `${agent.tenantID}:${agent.agentID}` : `legacy/${workspaceID(env)}`,
    team: actor.team, user: actor.user,
  }
}

async function ownerID(owner: WorkspaceCredentialOwner) {
  return sha256Hex(JSON.stringify([owner.namespace, owner.team, owner.user]))
}

export async function workspaceCredentialStub(env: Env, owner: WorkspaceCredentialOwner) {
  return env.SETTINGS.getByName(`workspace-connection:${await ownerID(owner)}`)
}

export class WorkspaceCredentialVault {
  constructor(private readonly env: Env, private readonly state: DurableObjectState) {}

  private async target(owner: WorkspaceCredentialOwner, workspace: string) {
    const next = backend.workspaceCredentialTarget
    if (next("namespace", owner.namespace.length) !== "team") return undefined
    if (next("team", SLACK_ACTOR_ID.test(owner.team)) !== "user") return undefined
    if (next("user", SLACK_ACTOR_ID.test(owner.user)) !== "hash-owner") return undefined
    if (next("owner", this.state.id.name === `workspace-connection:${await ownerID(owner)}`) !== "resolve") return undefined
    const connection = resolveWorkspaceStatus(workspace, workspaceStatusConnections(this.env.WORKSPACE_STATUS_CONNECTIONS),
      workspaceStatusProviders(this.env.WORKSPACE_STATUS_PROVIDERS))
    if (next("connection", Boolean(connection)) !== "hash-connection" || !connection) return undefined
    const id = await connectionID(connection)
    return { connection, namespace: owner.namespace, key: `connection:${id}:apiKey` }
  }

  async read(owner: WorkspaceCredentialOwner, workspace: string): Promise<SavedWorkspaceStatus> {
    const input = { target: await this.target(owner, workspace), vault: accountVault(this.env, this.state.storage) }
    if (!backend.workspaceCredentialRead(input)) return { kind: "unavailable" }
    const { target, vault } = input
    const key = await vault.getSecret(target.namespace, target.key)
    if (!backend.workspaceCredentialStatus(key)) return { kind: "missing" }
    const result = await readWorkspaceStatus(target.connection, key)
    logEvent("workspace_access.saved_credential_used", { result: result.kind })
    return result
  }

  async remember(owner: WorkspaceCredentialOwner, workspace: string, key: string, verifiedAt: number): Promise<boolean> {
    const target = await this.target(owner, workspace)
    if (!target || !backend.workspaceCredentialRemember(key, verifiedAt)) return false
    return this.state.storage.transaction(async txn => {
      const vault = accountVault(this.env, txn)
      if (!backend.workspaceCredentialReadStamp(vault)) return false
      const stamp = `verified:${target.key}`
      const previous = await txn.get<number>(stamp)
      // Legacy promotions fill a missing connection. Older verified submissions cannot replace a newer key.
      const action = backend.workspaceCredentialWrite(previous, verifiedAt)
      if (action !== "secret-then-stamp") return action === "replay"
      await vault.setSecret(target.namespace, target.key, key)
      await txn.put(stamp, verifiedAt)
      return true
    })
  }
}

function connectionID(connection: WorkspaceStatusConnection) {
  return sha256Hex(JSON.stringify([connection.url, connection.auth]))
}
