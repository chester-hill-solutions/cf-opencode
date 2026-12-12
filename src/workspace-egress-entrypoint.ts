import { WorkerEntrypoint } from "cloudflare:workers"
import { interceptWorkspaceRequest, type WorkspaceEgressScope } from "./workspace-egress"
import type { SettingsEnv } from "./vault"

/** Bound by the conversation DO only. No public fetch route or private network binding. */
export class WorkspaceEgress extends WorkerEntrypoint<SettingsEnv, WorkspaceEgressScope> {
  override fetch(request: Request) {
    return interceptWorkspaceRequest(request, this.ctx.props, this.env, outbound => fetch(outbound))
  }
}
