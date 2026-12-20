import { DurableObject } from "cloudflare:workers"
import { ContentObjectHost, ContentStore } from "@chester-hill-solutions/stow-s3/project"
import { AsyncEmbeddedStow } from "@chester-hill-solutions/stow-s3/worker"
import { decodeEmbeddedResponse } from "@chester-hill-solutions/stow-s3/embedded"
import "./assets/wasm_exec.js"
import compiled from "./assets/stow-runtime.wasm"
import { ObjectContentAdapter } from "./content-adapter"
import { embeddedAPI, phase } from "./contract.mjs"
import { exportObjects, restoreObjects } from "./backup.mjs"
import { workspacePhase } from "./workspace-api.mjs"

export class Workspace extends DurableObject {
  instance = crypto.randomUUID()
  async fetch(request) {
    const name = new URL(request.url).pathname.split("/").at(-1)
    if (request.method !== "POST") return new Response(null, { status: 405 })
    const go = new globalThis.Go()
    const instance = await WebAssembly.instantiate(compiled, go.importObject)
    const running = go.run(instance)
    const bridge = globalThis.stow
    let runtime
    try {
      const adapter = new ObjectContentAdapter(this.ctx.storage, this.env.BLOBS, this.ctx.id.toString() + "/")
      await adapter.open("fixture")
      const host = new ContentObjectHost(new ContentStore(adapter, { cacheBytes: 0, chunkBytes: 16384 }))
      const receipt = await bridge.openHost(JSON.stringify({version: 2, op: "open", options: {maxBytes: 1000000, maxObjects: 16}}), host)
      const opened = decodeEmbeddedResponse(JSON.parse(receipt.metadata), 2)
      runtime = AsyncEmbeddedStow.attach({ callBinary: (request, data = new Uint8Array()) => bridge.callBinaryAsync(request, data) }, opened.handle, opened.capabilities)
      const api = embeddedAPI(runtime)
      let observed
      if (name === "export") observed = await exportObjects(api)
      else if (name === "restore") observed = await restoreObjects(api, await request.json())
      else if (name.startsWith("workspace-")) observed = await workspacePhase(api, name, await request.json())
      else observed = await phase(api, name)
      return Response.json({ instance: this.instance, observed, capabilities: opened.capabilities, usage: await adapter.usage() })
    } finally {
      try { await runtime?.close() } finally {
        bridge.exit()
        await running
        for (const timer of go._scheduledTimeouts.values()) clearTimeout(timer)
      }
    }
  }
}
export default { fetch(request, env) {
  const parts = new URL(request.url).pathname.split("/")
  if (["workspace-reserve-native-writer", "workspace-try-native-writer", "workspace-inspect-native-writer", "workspace-cancel-unissued-native-writer", "workspace-publish-native-edits", "workspace-abort-native-writer", "workspace-drain-writers"].includes(parts.at(-1))) {
    return new Response(null, { status: 404 })
  }
  const prefix = parts[1]
  const target = ({
    cold: "restored", files: "files",
    "backup-native-source": "backup-native-source",
    "backup-native-dest": "backup-native-dest",
    "backup-native-interrupt": "backup-native-interrupt",
    "backup-embedded-source": "backup-embedded-source",
    "backup-embedded-dest": "backup-embedded-dest",
    "backup-embedded-interrupt": "backup-embedded-interrupt",
  })[prefix] ?? "repo"
  return env.WORKSPACE.getByName(target).fetch(request)
} }
