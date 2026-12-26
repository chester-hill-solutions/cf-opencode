import { bool, callOut, wasm, writeText } from "./runtime.js"

export const githubPolicy: Readonly<{
  origin: string; accept: string; version: string; agent: string
  readMs: number; writeMs: number; bodyMs: number; maxBytes: number; maxAfter: number
  maxLabels: number; maxTitle: number; maxBody: number
  marker: string; title: string; mention: string; indent: string; category: string
}> = Object.freeze(JSON.parse(callOut(wasm.feedback_github_policy)))

export const feedbackGithub = {
  approved(body: string, facts: { source: boolean; link: boolean; labeled: boolean; ready: boolean }) {
    const { source, link, labeled, ready } = facts
    const start = githubPolicy.marker.length
    const end = start + 64
    if (!body.startsWith(githubPolicy.marker) || !body.startsWith(" -->\n", end)) return false
    const { pointer, length } = writeText(body.slice(start, end))
    return bool(wasm.feedback_github_approved(Number(source), Number(link), pointer, length, Number(labeled), Number(ready)))
  },
  current(title: boolean, body: boolean, number: boolean) {
    return bool(wasm.feedback_github_current(Number(title), Number(body), Number(number)))
  },
  receipt(link: boolean, labeled: boolean) {
    const code = wasm.feedback_github_receipt(Number(link), Number(labeled))
    return code === 0 ? undefined : code === 2
  },
  write(status: number) {
    if (typeof status !== "number") return "unknown"
    switch (wasm.feedback_github_write(status)) {
      case 1: return "read"
      case 2: return "rejected"
      default: return "unknown"
    }
  },
  transient: (status: number) => bool(wasm.feedback_github_transient(status)),
  limited(status: number, after: string | null, exhausted: boolean) {
    return bool(wasm.feedback_github_limited(status, Number(Boolean(after)), Number(exhausted)))
  },
  delay: (limited: boolean, seconds: number, resetMs = 0) => wasm.feedback_github_delay(Number(limited), seconds, resetMs),
}
