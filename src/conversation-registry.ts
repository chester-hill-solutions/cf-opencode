import { registry, RegistryStep, type RegistryItem } from "./blood/api-conversation-registry"
import { branchReference } from "./workspace-repository"

function registryRequest(request: Request, url: URL) {
  const layout = registry.layout()
  const get = request.method === "GET"
  const list = get && url.pathname === layout.list
  const scope = list ? url.searchParams.get(layout.scope) : null
  const step = registry.routeFacts(get, !list && request.method === "POST", list, scope)
  return { layout, scope, step }
}

/** Called inside the Settings queue. Reads and ordinary activity must never
 * replace a previously confirmed branch identity with unverified input. */
export async function conversationRegistry(storage: DurableObjectStorage, request: Request, url: URL): Promise<Response> {
  const { layout, scope, step } = registryRequest(request, url)
  if (step === RegistryStep.Unsupported) return new Response(null, { status: step })
  if (step !== RegistryStep.Post) {
    const stored = await storage.list<RegistryItem>({ prefix: layout.prefix + (scope ?? "") })
    return Response.json({ conversations: registry.conversations(stored.values(), step) })
  }

  const { key, branch } = await request.json<{ key: string; branch?: unknown }>()
  const id = key && layout.prefix + key
  const action = registry.write(key, key && url.pathname, branch)
  if (action === RegistryStep.Missing) return Response.json(layout.missing, { status: action })
  if (action === RegistryStep.Delete) await storage.delete(id)
  else {
    const label = action === RegistryStep.Retain ? (await storage.get<RegistryItem>(id))?.branch : branchReference(branch)
    await storage.put(id, registry.item(key, Date.now(), label))
  }
  return Response.json(layout.success)
}
