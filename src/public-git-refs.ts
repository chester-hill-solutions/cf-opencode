import { baseBackend as backend } from "./blood/api-base"

const contentType = "application/x-git-upload-pack-advertisement"
const maxBytes = 512 * 1024
const invalid = () => new Error("Public Git reference advertisement unavailable.")

async function advertisement(stream: ReadableStream<Uint8Array> | null): Promise<Uint8Array> {
  if (!stream) throw invalid()
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of stream) {
    total += chunk.byteLength
    if (total > maxBytes) throw invalid()
    chunks.push(chunk)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  return bytes
}

/** Public Git smart HTTP advertises exact refs in byte-length-prefixed packets. */
function advertisedHead(bytes: Uint8Array, branch: string): string | null {
  const head = backend.advertisedHead(bytes, branch)
  if (head === undefined) throw invalid()
  return head
}

export async function readPublicGitHead(input: { owner: string; repo: string; branch: string }, fetcher: typeof fetch): Promise<string | null> {
  const repo = `${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`
  const response = await fetcher(`https://github.com/${repo}.git/info/refs?service=git-upload-pack`, {
    method: "GET", headers: { accept: contentType, "cache-control": "no-cache" },
    redirect: "manual", signal: AbortSignal.timeout(10_000),
  })
  if (response.status !== 200 || response.headers.get("content-type") !== contentType) {
    void response.body?.cancel().catch(() => {})
    throw invalid()
  }
  return advertisedHead(await advertisement(response.body), input.branch)
}
