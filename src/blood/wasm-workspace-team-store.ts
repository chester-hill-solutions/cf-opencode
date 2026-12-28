/** Wasm export signatures for workspace team-store decisions. */
export interface WorkspaceTeamStoreWasmExports {
  workspace_owner_error(available: number, out: number, outLength: number): number
  workspace_owner_fields(hasUser: number, user: number, tenant: number, agent: number, out: number, outLength: number): number
  workspace_manager(input: number, length: number, out: number, outLength: number): number
  workspace_team_constants(input: number, length: number, out: number, outLength: number): number
  workspace_team_names(input: number, length: number, out: number, outLength: number): number
  workspace_team_action(input: number, length: number, out: number, outLength: number): number
  workspace_team_error(input: number, length: number, out: number, outLength: number): number
  workspace_team_delegates(input: number, length: number, out: number, outLength: number): number
  workspace_team_inactive(input: number, length: number, out: number, outLength: number): number
  workspace_team_exact(input: number, length: number, out: number, outLength: number): number
  workspace_team_authority(input: number, length: number, out: number, outLength: number): number
  workspace_team_view(input: number, length: number, out: number, outLength: number): number
  workspace_team_commit(input: number, length: number, out: number, outLength: number): number
  workspace_team_invite(input: number, length: number, out: number, outLength: number): number
  workspace_team_cancel(input: number, length: number, out: number, outLength: number): number
  workspace_team_update(input: number, length: number, out: number, outLength: number): number
  workspace_team_update_apply(input: number, length: number, out: number, outLength: number): number
  workspace_team_invitation(input: number, length: number, out: number, outLength: number): number
  workspace_team_join(input: number, length: number, out: number, outLength: number): number
  workspace_team_join_accept(input: number, length: number, out: number, outLength: number): number
  workspace_team_manage(input: number, length: number, out: number, outLength: number): number
  workspace_team_route(input: number, length: number, out: number, outLength: number): number
  workspace_team_serve_phase(input: number, length: number, out: number, outLength: number): number
  workspace_team_directory_gate(input: number, length: number, out: number, outLength: number): number
  workspace_team_directory_dispatch(input: number, length: number, out: number, outLength: number): number
  workspace_team_index(input: number, length: number, out: number, outLength: number): number
}
