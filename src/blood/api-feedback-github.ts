import type { FeedbackIssue } from "../harness-feedback-github.js"
import { fields } from "./device-credentials.js"
import { bool, codePointLength, callOut, wasm, writeText } from "./runtime.js"

export const githubPolicy: Readonly<{
  origin: string; accept: string; version: string; agent: string
  readMs: number; writeMs: number; bodyMs: number; maxBytes: number; maxAfter: number
  maxLabels: number; maxTitle: number; maxBody: number
  marker: string; title: string; mention: string; indent: string; category: string
}> = Object.freeze(JSON.parse(callOut(wasm.feedback_github_policy)))

type IssueLink = Pick<FeedbackIssue, "number" | "html_url" | "labels">

// Read and project children before checking presence. Keep visiting siblings
// after a failure, without enumerating extras or serializing the webhook.
function field<T>(record: Record<string, unknown>, key: string, project: (value: unknown) => T) {
  const result = project(record[key])
  return key in record ? result : undefined
}

function text(value: unknown) {
  return typeof value === "string" ? value : undefined
}

function id(value: unknown) {
  return typeof value === "number" ? value : undefined
}

// Max-length checks also observe length getters on malformed inputs.
function checkLength(value: unknown, limit: number) {
  const candidate = value as { length?: number } | null | undefined
  if (candidate?.length !== undefined) void (candidate.length <= limit)
}

function boundedText(value: unknown, limit: number) {
  if (typeof value === "string") return value
  checkLength(value, limit)
  return undefined
}

function points(value: string | undefined) {
  return value === undefined ? -1 : codePointLength(value)
}

function labels(value: unknown) {
  if (!Array.isArray(value) || !bool(wasm.feedback_github_labels(value.length))) {
    checkLength(value, githubPolicy.maxLabels)
    return
  }
  const result: IssueLink["labels"] = new Array(value.length)
  let valid = true
  for (let i = 0; i < value.length; i++) {
    const name = field(fields(value[i]), "name", text)
    if (name === undefined) valid = false
    else result[i] = { name }
  }
  return valid && bool(wasm.feedback_github_labels(result.length)) ? result : undefined
}

function issueLink(value: unknown): IssueLink | undefined {
  const record = fields(value)
  const number = field(record, "number", id)
  const html_url = field(record, "html_url", text)
  const names = field(record, "labels", labels)
  if (!bool(wasm.feedback_github_link(Number(Number.isSafeInteger(number)), Number(number !== undefined && number > 0),
    Number(html_url !== undefined), Number(names !== undefined)))) return
  return { number, html_url, labels: names } as IssueLink
}

function issueDetails(value: unknown): FeedbackIssue | undefined {
  const record = fields(value)
  const link = issueLink(record)
  const title = field(record, "title", item => boundedText(item, githubPolicy.maxTitle))
  const body = field(record, "body", item => boundedText(item, githubPolicy.maxBody))
  const state = field(record, "state", text)
  const pull = record.pull_request
  const projection = wasm.feedback_github_details(Number(link !== undefined), points(title),
    points(body), Number(state === "open"), Number("pull_request" in record), Number(pull === undefined))
  if (!projection) return
  return { ...link, title, body, state: "open", ...(projection === 2 ? { pull_request: undefined } : {}) } as FeedbackIssue
}

function approval(value: unknown, ready: string) {
  const record = fields(value)
  const action = field(record, "action", text)
  const label = field(record, "label", item => field(fields(item), "name", text))
  const sender = field(record, "sender", item => field(fields(item), "type", text))
  const repository = field(record, "repository", item => {
    const source = fields(item)
    return { full_name: field(source, "full_name", text), id: field(source, "id", id) }
  })
  const issue = field(record, "issue", issueDetails)
  const repositoryID = repository?.id
  if (!bool(wasm.feedback_github_event(Number(action === "labeled"), Number(label === ready), Number(sender === "User"),
    Number(repository?.full_name !== undefined), Number(Number.isSafeInteger(repositoryID)),
    Number(repositoryID !== undefined && repositoryID > 0), Number(issue !== undefined)))) return
  return { repository: { full_name: repository?.full_name as string, id: repositoryID as number }, issue: issue as FeedbackIssue }
}

export const feedbackGithub = {
  issueLink, issueDetails, approval,
  approved(body: string, facts: { source: boolean; link: boolean; labeled: boolean; ready: boolean }) {
    const { source, link, labeled, ready } = facts
    const start = githubPolicy.marker.length
    const end = start + 64
    if (!body.startsWith(githubPolicy.marker) || !body.startsWith(" -->\n", end)) return false
    const shape = body.slice(start, end).replace(/[^0-9a-f]/g, "!").replace(/[0-9a-f]/g, "a")
    const { pointer, length } = writeText(shape)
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
