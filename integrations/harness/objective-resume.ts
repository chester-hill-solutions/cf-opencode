import { objectivePath } from "../../src/objective-link"

/** Never accept a shell command, a browser cookie, a return URL or credentials. */
export function resumeURL(origin: string, id: string) {
  if (!/^https?:\/\/[a-z0-9.[\]:-]+\/?$/i.test(origin)) throw new Error("Invalid origin")
  const url = new URL(origin)
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (url.protocol !== "https:" && !local) throw new Error("HTTPS required")
  return new URL(objectivePath(id), url).href
}

export async function resumeGoal(args: string[], open: (url: string) => Promise<void>) {
  const [origin, id, action] = args
  if (!origin || !id || args.length > 3 || (action !== undefined && action !== "--open")) throw new Error("Invalid arguments")
  const link = resumeURL(origin, id)
  if (action) await open(link)
  return link
}
