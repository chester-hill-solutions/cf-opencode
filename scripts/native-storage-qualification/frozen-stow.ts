// The frozen qualification image runs one `bun -e` argument, with no Wasm
// sidecar. Keep its two v1 checks compatible with the deployed controller.
// The live controller and Worker use Blood; only the probe build imports this.
export const baseBackend = {
  stowWorkspaceId(value: string): boolean {
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  },
  stowWorkspaceEndpoint(value: string): boolean {
    const match = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([0-9]{1,5})\/?$/.exec(value)
    const port = Number(match?.[1])
    return port >= 1 && port <= 65535
  },
}
