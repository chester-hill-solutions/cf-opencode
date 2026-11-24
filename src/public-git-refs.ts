const contentType = "application/x-git-upload-pack-advertisement"
const servicePrefix = "001e# service=git-upload-pack\n0000"
const maxBytes = 512 * 1024
const decoder = new TextDecoder()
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

function reference(packet: Uint8Array, first: boolean): { sha: string; ref: string } {
  const line = decoder.decode(packet)
  if (!line.endsWith("\n")) throw invalid()
  const [metadata = "", capabilities] = line.slice(0, -1).split("\0", 2)
  if (!first && capabilities !== undefined) throw invalid()
  const match = /^([a-f0-9]{40}|[a-f0-9]{64}) (HEAD|refs\/\S+|capabilities\^\{\})$/.exec(metadata)
  if (!match?.[1] || !match[2]) throw invalid()
  return { sha: match[1], ref: match[2] }
}

function packetEnd(size: string, offset: number, byteLength: number): number {
  if (!/^[0-9a-f]{4}$/.test(size)) throw invalid()
  const next = offset + parseInt(size, 16)
  if (next <= offset + 4 || next > byteLength) throw invalid()
  return next
}

/** Public Git smart HTTP advertises exact refs in byte-length-prefixed packets. */
function advertisedHead(bytes: Uint8Array, branch: string): string | null {
  if (decoder.decode(bytes.subarray(0, servicePrefix.length)) !== servicePrefix) throw invalid()
  let offset = servicePrefix.length
  let head: string | null = null
  const target = `refs/heads/${branch}`
  while (offset + 4 <= bytes.byteLength) {
    const size = decoder.decode(bytes.subarray(offset, offset + 4))
    if (size === "0000" && offset + 4 === bytes.byteLength) return head
    const next = packetEnd(size, offset, bytes.byteLength)
    const { sha, ref } = reference(bytes.subarray(offset + 4, next), offset === servicePrefix.length)
    offset = next
    if (ref !== target) continue
    if (head !== null || /^0+$/.test(sha)) throw invalid()
    head = sha
  }
  throw invalid()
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
