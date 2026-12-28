/**
 * Publication receipt contract. Validation runs in
 * blood/backend/publication_contract.blood. The browser and Worker share
 * the wire types, error class and patterns in workspace-publication-fields.
 */
import { baseBackend as backend } from "./blood/api-base"
import {
  type PublicationReceipt, invalidPublication,
  PUBLICATION_COMMIT, PUBLICATION_PULL_URL, PUBLICATION_UUID,
} from "./workspace-publication-fields"

export * from "./workspace-publication-fields"

/** Share guidance across passive status and action refusals. Unknown blocks still prevent publishing. */
export function publicationBlockReason(blocked: unknown): string {
  return backend.publicationBlockReason(blocked)
}

/** Map the exported pattern constants onto Blood's bounded pattern set. */
function patternCode(pattern: RegExp | undefined): number {
  if (pattern === undefined) return 0
  if (pattern === PUBLICATION_UUID) return 1
  if (pattern === PUBLICATION_COMMIT) return 2
  if (pattern === PUBLICATION_PULL_URL) return 3
  return -1
}

export function publicationString(value: unknown, pattern?: RegExp): string {
  const code = patternCode(pattern)
  if (code < 0) {
    // A caller-supplied RegExp outside the exported set keeps its original test.
    const text = backend.validatePublicationString(value, 0)
    if (text === undefined || pattern === undefined || !pattern.test(text)) invalidPublication()
    return text
  }
  const result = backend.validatePublicationString(value, code)
  if (result === undefined) invalidPublication()
  return result
}

export function publicationBoolean(value: unknown): boolean {
  const result = backend.validatePublicationBoolean(value)
  if (result < 0) invalidPublication()
  return result === 1
}

export function publicationInteger(value: unknown, minimum: number): number {
  const result = backend.validatePublicationInteger(value, minimum)
  if (Number.isNaN(result)) invalidPublication()
  return result
}

export function parsePublicationReceipt(value: unknown): PublicationReceipt {
  const result = backend.parsePublicationReceipt(value)
  if (!result.ok) invalidPublication()
  return {
    schemaVersion: 1,
    requestID: result.receipt.requestID,
    repository: result.receipt.repository,
    branch: result.receipt.branch,
    baseBranch: result.receipt.baseBranch,
    commit: result.receipt.commit,
    pullRequest: {
      number: result.receipt.pullRequest.number,
      url: result.receipt.pullRequest.url,
      draft: result.receipt.pullRequest.draft,
    },
    publishedAt: result.receipt.publishedAt,
  }
}
