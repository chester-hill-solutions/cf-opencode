export interface WorkspaceCredentialVaultWasmExports {
  workspace_credential_target(stage: number, observation: number): 0 | 1 | 2 | 3 | 4 | 5
  workspace_credential_read(target: number, vault: number, secret: number): 0 | 1 | 2 | 3
  workspace_credential_remember(length: number, printable: number, verified: number): 0 | 1
  workspace_credential_transaction(vault: number, loaded: number, previous: number, verified: number): 0 | 1 | 2 | 3
}
