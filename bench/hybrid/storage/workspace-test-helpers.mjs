export const HEAD = "workspace/head"
export const encoder = new TextEncoder()
export const decoder = new TextDecoder()

function precondition() {
  const error = new Error("precondition failed")
  error.status = 412
  return error
}

export function memoryApi() {
  const objects = new Map()
  const reads = new Map()
  let nextEtag = 1
  let writes = 0
  return {
    objects,
    async put(key, data, options = {}) {
      writes++
      const previous = objects.get(key)
      if (options.ifNoneMatch === "*" && previous) throw precondition()
      if (options.ifMatch !== undefined && previous?.etag !== options.ifMatch) throw precondition()
      const stored = new Uint8Array(data)
      const etag = `etag-${nextEtag++}`
      objects.set(key, { data: stored, etag, contentType: options.contentType })
      return { etag }
    },
    async get(key) {
      reads.set(key, (reads.get(key) ?? 0) + 1)
      const stored = objects.get(key)
      if (!stored) {
        const error = new Error(`not found: ${key}`)
        error.status = 404
        throw error
      }
      return { data: new Uint8Array(stored.data), etag: stored.etag, contentType: stored.contentType }
    },
    precondition: error => error?.status === 412,
    writeCount: () => writes,
    readCount: key => reads.get(key) ?? 0,
  }
}

export function storedHead(api) {
  return api.get(HEAD).then(row => JSON.parse(decoder.decode(row.data)).revisionID)
}
