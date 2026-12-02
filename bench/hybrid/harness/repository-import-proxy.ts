import { forwardPrivateWorkspaceRequest } from "../../../src/workspace-peer"

export default {
  fetch(request: Request, env: { PRIVATE_HOST_URL: string; PRIVATE_PEER_TOKEN: string }): Promise<Response> {
    return forwardPrivateWorkspaceRequest(request, env.PRIVATE_HOST_URL, env.PRIVATE_PEER_TOKEN)
  },
}
