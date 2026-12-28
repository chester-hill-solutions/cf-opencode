import { callJson, scalarText, wasm } from "./runtime.js"

export interface GitHubReviewWebhookConstantsJson {
  deliveryPath: string
  maxBodyBytes: number
  bodyReadTimeoutMs: number
}

export type GitHubReviewWebhookFailureJson = { ok: false; error: string }

export type GitHubReviewWebhookPathPlanJson =
  | { ok: true; path: string }
  | GitHubReviewWebhookFailureJson

export type GitHubReviewWebhookSecretPlanJson =
  | { ok: true; message: string }
  | GitHubReviewWebhookFailureJson

export type GitHubReviewWebhookRouteJson =
  | { ok: true; key: string; ruleID: string }
  | { ok: false }

export type GitHubReviewWebhookRequestPlanJson =
  | { kind: "response"; status: number }
  | { kind: "ok"; key: string; ruleID: string; signature: string }

export type GitHubReviewWebhookSignature = string | null

export interface GitHubReviewWebhookEventJson {
  repository: string
  repositoryID: number
  pullNumber: number
  baseBranch: string
  baseRepositoryID: number
  headSHA: string
  draft: boolean
  labels: string[]
  state: "open" | "closed"
  reviewer: { kind: "user" | "team"; id: number }
}

export interface GitHubReviewWebhookDeliveryJson {
  ruleID: string
  deliveryID: string
  event: GitHubReviewWebhookEventJson
}

export type GitHubReviewWebhookDeliveryPlanJson =
  | { kind: "response"; status: number }
  | { kind: "delivery"; delivery: GitHubReviewWebhookDeliveryJson }

// Preserve the existing string ABI without copying credentials into shared
// Wasm memory. The master gate reads UTF-8 byte count only. Signature checks
// read the literal scheme and UTF-16 length; WebCrypto verifies the original.
const encoder = new TextEncoder()

function masterShape(master: string | null) {
  if (typeof master !== "string") return null
  return "x".repeat(encoder.encode(master.slice(0, 32)).length)
}

function signatureShape(signature: GitHubReviewWebhookSignature) {
  if (typeof signature !== "string") return null
  const prefix = signature.startsWith("sha256=") ? "sha256=" : ""
  return prefix.padEnd(Math.min(signature.length, 72), "x")
}

export const githubReviewWebhookBackend = {
  githubReviewWebhookConstants(): GitHubReviewWebhookConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.github_review_webhook_constants(p, l, o, ol))
  },
  githubReviewWebhookPath(key: string, ruleID: string): GitHubReviewWebhookPathPlanJson {
    return callJson({ key, ruleID }, (p, l, o, ol) => wasm.github_review_webhook_path(p, l, o, ol))
  },
  githubReviewWebhookSecretPlan(master: string, key: string, ruleID: string): GitHubReviewWebhookSecretPlanJson {
    return callJson({ master: masterShape(master), key, ruleID }, (p, l, o, ol) => wasm.github_review_webhook_secret_plan(p, l, o, ol))
  },
  githubReviewWebhookRoute(pathname: string): GitHubReviewWebhookRouteJson {
    return callJson({ pathname }, (p, l, o, ol) => wasm.github_review_webhook_route(p, l, o, ol))
  },
  githubReviewWebhookSignatureValid(signature: GitHubReviewWebhookSignature): boolean {
    return callJson({ signature: signatureShape(signature) }, (p, l, o, ol) => wasm.github_review_webhook_signature_valid(p, l, o, ol))
  },
  githubReviewWebhookContentTypeValid(contentType: string | null): boolean {
    return callJson({ contentType }, (p, l, o, ol) => wasm.github_review_webhook_content_type_valid(p, l, o, ol))
  },
  githubReviewWebhookRequestPlan(input: {
    method: string
    pathname: string
    master: string | null
    contentType: string | null
    signature: GitHubReviewWebhookSignature
  }): GitHubReviewWebhookRequestPlanJson {
    const { method, pathname, master, contentType, signature } = input
    const facts = { method, pathname, master: masterShape(master), contentType, signature: signatureShape(signature) }
    const plan = callJson<GitHubReviewWebhookRequestPlanJson>(facts, (p, l, o, ol) =>
      wasm.github_review_webhook_request_plan(p, l, o, ol))
    // Match the old JSON round trip for isolated UTF-16 surrogates.
    if (plan.kind === "ok") plan.signature = scalarText(signature ?? "")
    return plan
  },
  githubReviewWebhookDeliveryPlan(input: {
    ruleID: string
    deliveryID: string
    eventName: string
    bodyParsed: boolean
    payload: unknown
  }): GitHubReviewWebhookDeliveryPlanJson {
    return callJson({ ...input, payload: input.payload ?? null }, (p, l, o, ol) =>
      wasm.github_review_webhook_delivery_plan(p, l, o, ol))
  },
  githubReviewWebhookForwardStatus(ok: boolean): number {
    return callJson({ ok }, (p, l, o, ol) => wasm.github_review_webhook_forward_status(p, l, o, ol))
  },
}