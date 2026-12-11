/**
 * R1-4c reference client. It uses only the public HTTP surface — no Slack
 * credentials, no Durable Object bindings, no internal routes — so it is the
 * evidence that the caller contract works for a non-Slack integration.
 */
import type { WorkOrderDetails } from "../../src/work-order"
import type { WorkspaceRevisionSelection } from "../../src/workspace-revision"
import { readBoundedResponseBytes } from "../../src/http-json"
import { parseWorkspacePatch } from "../../src/workspace-patch"
import { SOURCE_PATCH_LIMIT, WORKSPACE_SOURCE_CHECKPOINT, sourceCheckpointSHA256 } from "../../src/workspace-source-checkpoint"

export interface CliConfig {
  baseUrl: string
  token: string
}

export class CliError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`${status} ${code}`)
  }
}

export type Delivery = "queue" | "steer" | "interrupt"

export interface SubmitBody {
  text: string
  workOrder?: WorkOrderDetails
  user?: string
  idempotencyKey?: string
  delivery?: Delivery
  replaceQueue?: boolean
  model?: string
}

export interface AnswerBody {
  decision?: "once" | "always" | "reject" | "allow_repository_inspection" | "use_repository_tools"
  turnID?: string
  answer?: Record<string, string | number | boolean | string[]>
}

export function client(config: CliConfig) {
  const base = config.baseUrl.replace(/\/+$/, "")
  const call = async (method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${config.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const payload = await response.json().catch(() => undefined) as { error?: string } | undefined
    if (!response.ok) throw new CliError(response.status, payload?.error ?? "request_failed")
    return payload
  }
  const conversation = (key: string, suffix = "") =>
    `/api/conversations/${encodeURIComponent(key)}${suffix}`
  const turn = (id: string) => `/turns/${encodeURIComponent(id)}`

  async function recoverSource(key: string, digest?: string) {
    const query = digest ? `?sha256=${encodeURIComponent(digest)}` : ""
    const response = await fetch(`${base}${conversation(key, `${WORKSPACE_SOURCE_CHECKPOINT}/patch`)}${query}`, {
      headers: { authorization: `Bearer ${config.token}` }, signal: AbortSignal.timeout(15_000), redirect: "error",
    })
    if (!response.ok) {
      const payload = await response.json().catch(() => undefined) as { error?: string } | undefined
      throw new CliError(response.status, payload?.error ?? "request_failed")
    }
    const bytes = new Uint8Array(await readBoundedResponseBytes(response, SOURCE_PATCH_LIMIT, 10_000))
    const sha256 = await sourceCheckpointSHA256(bytes)
    if (sha256 !== response.headers.get("x-aboiteau-source-sha256") || (digest && sha256 !== digest)) throw new Error("Source checkpoint digest mismatch.")
    return { bytes, sha256, revision: parseWorkspacePatch(bytes).revision }
  }

  return {
    submit: (key: string, body: SubmitBody) => call("POST", conversation(key, "/messages"), body),
    review: (key: string) => call("GET", conversation(key, "/workspace/review")),
    sourceCheckpoint: (key: string) => call("GET", conversation(key, WORKSPACE_SOURCE_CHECKPOINT)),
    captureSource: (key: string) => call("POST", conversation(key, WORKSPACE_SOURCE_CHECKPOINT)),
    recoverSource,
    revise: (key: string, body: { text: string; idempotencyKey: string; revision: WorkspaceRevisionSelection }) =>
      call("POST", conversation(key, "/messages"), body),
    turns: (key: string) => call("GET", conversation(key, "/turns")),
    status: (key: string, turnID: string) => call("GET", conversation(key, turn(turnID))),
    reply: (key: string, turnID: string) => call("GET", conversation(key, `${turn(turnID)}/reply`)),
    cancel: (key: string, turnID: string) => call("POST", conversation(key, `${turn(turnID)}/cancel`), {}),
    questions: (key: string) => call("GET", conversation(key, "/questions")),
    answer: (key: string, questionID: string, body: AnswerBody) =>
      call("POST", conversation(key, `/questions/${encodeURIComponent(questionID)}`), body),
  }
}

export type CliClient = ReturnType<typeof client>
