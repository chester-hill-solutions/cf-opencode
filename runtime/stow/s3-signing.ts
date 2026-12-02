import { createHash, createHmac } from "node:crypto"

export type S3SigningCredentials = {
  endpoint: string
  region: string
  bucket: string
  access_key_id: string
  secret_access_key: string
}

export type S3SigningOptions = {
  query?: Record<string, string>
  headers?: Record<string, string>
  body?: Uint8Array
  now?: Date
}

export type SignedS3Request = { path: string; headers: Record<string, string> }

export const digest = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex")

const encode = (value: string): string => encodeURIComponent(value).replace(/[!'()*]/g,
  character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)

/** Sign one path-style S3 request without normalizing its raw object key. */
export function signedRequest(
  credentials: S3SigningCredentials,
  method: string,
  key: string,
  options: S3SigningOptions = {},
): SignedS3Request {
  const endpoint = new URL(credentials.endpoint)
  if (!/^http:\/\/(127\.0\.0\.1|\[::1\]):\d+\/?$/.test(credentials.endpoint)) throw new Error("loopback S3 endpoint required")
  const path = `/${encode(credentials.bucket)}/${key.split("/").map(encode).join("/")}`
  const queryEntries: Array<[string, string]> = Object.entries(options.query ?? {}).map(([name, value]) => [encode(name), encode(value)])
  queryEntries.sort(([leftName, leftValue], [rightName, rightValue]) =>
    leftName < rightName ? -1 : leftName > rightName ? 1 : leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0)
  const query = queryEntries.map(([name, value]) => `${name}=${value}`).join("&")
  const timestamp = (options.now ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, "")
  const day = timestamp.slice(0, 8)
  const payloadHash = digest(options.body ?? new Uint8Array())
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(options.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value])),
    host: endpoint.host,
    "x-amz-date": timestamp,
    "x-amz-content-sha256": payloadHash,
  }
  const names = Object.keys(headers).sort()
  const canonicalHeaders = names.map(name => {
    const value = headers[name]
    if (value === undefined) throw new Error("S3 signing header is missing")
    return `${name}:${value.trim().replace(/\s+/g, " ")}\n`
  }).join("")
  const canonical = [method, path, query, canonicalHeaders, names.join(";"), payloadHash].join("\n")
  const scope = `${day}/${credentials.region}/s3/aws4_request`
  const hmac = (secret: string | Buffer, message: string): Buffer => createHmac("sha256", secret).update(message).digest()
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${credentials.secret_access_key}`, day), credentials.region), "s3"), "aws4_request")
  const signature = createHmac("sha256", signingKey)
    .update(`AWS4-HMAC-SHA256\n${timestamp}\n${scope}\n${digest(canonical)}`).digest("hex")
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${credentials.access_key_id}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`
  return { path: path + (query ? `?${query}` : ""), headers }
}
