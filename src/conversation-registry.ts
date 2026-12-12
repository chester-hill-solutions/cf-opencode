import { branchReference, type BranchReference } from "./workspace-repository"

interface RegistryItem { key: string; lastSeenAt: number; branch?: BranchReference }

async function readRegistry(storage: DurableObjectStorage, scope: string | null) {
  const stored = await storage.list<RegistryItem>({ prefix: "conversation:" + (scope ?? "") })
  const entries = [...stored.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt)
  const conversations = scope ? entries : entries.map(({ key, lastSeenAt }) => ({ key, lastSeenAt }))
  return Response.json({ conversations })
}

/** Called inside the Settings queue. Reads and ordinary activity must never
 * replace a previously confirmed branch identity with unverified input. */
export async function conversationRegistry(storage: DurableObjectStorage, request: Request, url: URL): Promise<Response> {
  if (request.method === "GET" && url.pathname === "/conversations") {
    return readRegistry(storage, url.searchParams.get("agentPrefix"))
  }
  if (request.method !== "POST") return new Response(null, { status: 405 })
  const { key, branch } = await request.json<{ key?: string; branch?: unknown }>()
  if (!key) return Response.json({ error: "key is required" }, { status: 400 })
  const id = "conversation:" + key
  if (url.pathname === "/conversations/delete") await storage.delete(id)
  else {
    const label = branch === undefined ? (await storage.get<RegistryItem>(id))?.branch : branchReference(branch)
    await storage.put(id, { key, lastSeenAt: Date.now(), ...(label && { branch: label }) })
  }
  return Response.json({ ok: true })
}
