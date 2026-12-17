import { env } from "cloudflare:test"
import type { WorkspaceObjectAPI } from "../../runtime/stow/workspace.mjs"

export function workspaceObjects(prefix: string): WorkspaceObjectAPI {
  return {
    async get(key) {
      const object = await env.CHECKPOINTS.get(prefix + key)
      if (!object) throw Object.assign(new Error("Missing workspace object"), { status: 404 })
      return { data: new Uint8Array(await object.arrayBuffer()), etag: object.etag, contentType: object.httpMetadata?.contentType }
    },
    async put(key, value, { ifNoneMatch, ifMatch, contentType }) {
      if (!ifNoneMatch && !ifMatch) throw new Error("Unconditional workspace write")
      const onlyIf = ifNoneMatch ? { etagDoesNotMatch: ifNoneMatch } : { etagMatches: ifMatch }
      const saved = await env.CHECKPOINTS.put(prefix + key, new Uint8Array(value), { onlyIf, httpMetadata: { contentType } })
      if (!saved) throw Object.assign(new Error("Workspace precondition failed"), { status: 412 })
    },
  }
}
