import { request as httpRequest, type IncomingHttpHeaders } from "node:http"
import { request as httpsRequest } from "node:https"
import { createConnection } from "node:net"
import { tlsOrigin } from "./tls"

const endpoint = new URL(tlsOrigin)

export interface TlsRequestOptions {
  path: string
  method?: string
  headers?: Record<string, string>
  body?: string
  ca?: string
  timeoutMs?: number
}

export interface TlsResponse {
  status: number
  headers: IncomingHttpHeaders
  body: string
}

export function tlsRequest(options: TlsRequestOptions): Promise<TlsResponse> {
  const { path, method = "GET", headers = {}, body, ca, timeoutMs = 5000 } = options
  return new Promise((resolve, reject) => {
    const request = httpsRequest({
      host: endpoint.hostname, port: Number(endpoint.port), path, method, headers,
      family: 4, servername: endpoint.hostname, agent: false, ...(ca === undefined ? {} : { ca }),
    }, response => {
      let text = ""
      response.setEncoding("utf8")
      response.on("data", chunk => { text += chunk })
      response.on("error", reject)
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }))
    })
    request.on("error", reject)
    request.setTimeout(timeoutMs, () => request.destroy(new Error("TLS probe timed out")))
    if (body !== undefined) request.write(body)
    request.end()
  })
}

export interface TlsStream {
  status: number
  contentType: string
  waitFor(pattern: RegExp, timeoutMs: number): Promise<string>
  close(): void
}

interface Waiter { pattern: RegExp; resolve(text: string): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }

export function openTlsStream(options: { ca: string; path: string; headers: Record<string, string>; timeoutMs?: number }): Promise<TlsStream> {
  const { ca, path, headers, timeoutMs = 5000 } = options
  return new Promise((resolve, reject) => {
    const waiters: Waiter[] = []
    let buffer = ""
    let settled = false
    let closed = false
    const failWaiters = (error: Error) => {
      for (const waiter of waiters.splice(0)) { clearTimeout(waiter.timer); waiter.reject(error) }
    }
    const request = httpsRequest({
      host: endpoint.hostname, port: Number(endpoint.port), path, headers,
      family: 4, servername: endpoint.hostname, agent: false, ca,
    }, response => {
      const status = response.statusCode ?? 0
      const contentType = String(response.headers["content-type"] ?? "")
      response.setEncoding("utf8")
      response.on("data", (chunk: string) => {
        buffer += chunk
        for (const waiter of [...waiters]) {
          if (!waiter.pattern.test(buffer)) continue
          const index = waiters.indexOf(waiter)
          if (index >= 0) waiters.splice(index, 1)
          clearTimeout(waiter.timer)
          waiter.resolve(buffer)
        }
      })
      response.on("end", () => { if (!closed) failWaiters(new Error("TLS stream ended before the expected frame")) })
      response.on("error", error => failWaiters(error))
      request.setTimeout(0)
      response.setTimeout(0)
      settled = true
      resolve({
        status, contentType,
        waitFor(pattern, ms) {
          if (pattern.test(buffer)) return Promise.resolve(buffer)
          return new Promise<string>((resolveFrame, rejectFrame) => {
            const waiter: Waiter = {
              pattern, resolve: resolveFrame, reject: rejectFrame,
              timer: setTimeout(() => {
                const index = waiters.indexOf(waiter)
                if (index >= 0) waiters.splice(index, 1)
                rejectFrame(new Error("Timed out waiting for TLS SSE frame"))
              }, ms),
            }
            waiters.push(waiter)
          })
        },
        close() {
          closed = true
          failWaiters(new Error("TLS stream closed"))
          request.destroy()
          response.destroy()
        },
      })
    })
    request.on("error", error => {
      if (settled) { failWaiters(error); return }
      reject(error)
    })
    request.setTimeout(timeoutMs, () => request.destroy(new Error("TLS stream open timed out")))
    request.end()
  })
}

export function plainHttpStatus(timeoutMs = 2000): Promise<{ status: number; location: string | undefined }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port: Number(endpoint.port), path: "/health", agent: false }, response => {
      response.resume()
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        location: typeof response.headers.location === "string" ? response.headers.location : undefined,
      }))
      response.on("error", reject)
    })
    request.on("error", reject)
    request.setTimeout(timeoutMs, () => request.destroy(new Error("Plain HTTP probe timed out")))
    request.end()
  })
}

export function tcpOpen(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port })
    let settled = false
    const finish = (open: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(timeoutMs, () => { socket.destroy(); finish(false) })
    socket.once("connect", () => finish(true))
    socket.once("error", error => {
      if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") finish(false)
      else reject(error)
    })
  })
}

export async function assertPortClosed(port: number, message: string) {
  if (await tcpOpen(port)) throw new Error(message)
}
