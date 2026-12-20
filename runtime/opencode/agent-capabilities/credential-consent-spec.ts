import { Schema } from "effect"

/**
 * The shared tool contract for the fixed hosted GitHub repository inspection.
 *
 * The hosted capability plugin forwards only discover/request/status/use/release
 * to the Worker's credential-consent route. The operation, reference and owner
 * decision stay host-owned; the model never supplies credentials, provider
 * URLs, arbitrary operations or approval decisions.
 */

export const GITHUB_REPOSITORY_INSPECTION_REFERENCE = "vault://connection/github"
export const GITHUB_REPOSITORY_INSPECTION_OPERATION = "github.repository.inspect"
export const GITHUB_SETUP_PATH = "/settings/#github"
export const CREDENTIAL_CONSENT_DISCOVER_STATES = ["missing", "expired", "approval_required"] as const
export type CredentialConsentDiscoverState = (typeof CREDENTIAL_CONSENT_DISCOVER_STATES)[number]
export const CREDENTIAL_CONSENT_ACTIONS = ["discover", "request", "status", "use", "release"] as const
export type CredentialConsentAction = (typeof CREDENTIAL_CONSENT_ACTIONS)[number]

export interface CredentialConsentInput {
  action: CredentialConsentAction
  repository?: string
  requestId?: string
  operationId?: string
}

const ID = /^[A-Za-z0-9_.:-]{1,128}$/
export const GITHUB_REPOSITORY_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/

function requestIdOf(input: CredentialConsentInput): string {
  const requestId = input.requestId?.trim()
  if (!requestId || !ID.test(requestId)) throw new Error("Provide the requestId returned by the request action.")
  return requestId
}

function repositoryOf(input: CredentialConsentInput): string {
  const repository = input.repository?.trim()
  const name = repository?.split("/")[1]
  if (!repository || !GITHUB_REPOSITORY_PATTERN.test(repository) || name === "." || name === "..") {
    throw new Error("Provide a GitHub repository as owner/name.")
  }
  return repository
}

/** Build the exact Worker agent-tool payload for one allowed action. */
export function credentialConsentRequest(input: CredentialConsentInput) {
  switch (input.action) {
    case "discover":
      return { action: "discover" }
    case "request":
      return {
        action: "request",
        ref: GITHUB_REPOSITORY_INSPECTION_REFERENCE,
        operation: GITHUB_REPOSITORY_INSPECTION_OPERATION,
        resource: repositoryOf(input),
      }
    case "status":
      return { action: "status", requestId: requestIdOf(input) }
    case "use": {
      const requestId = requestIdOf(input)
      const operationId = input.operationId?.trim() || requestId
      if (!ID.test(operationId)) throw new Error("operationId must be 1-128 identifier characters.")
      return { action: "use", requestId, operationId }
    }
    case "release":
      return { action: "release", requestId: requestIdOf(input) }
    default:
      throw new Error("Action must be discover, request, status, use or release.")
  }
}

export function credentialConsentSpec(execute: (input: CredentialConsentInput) => Promise<string>) {
  return {
    name: "github_repository_inspection",
    description: "Check and use workspace-owner approval for one fixed GitHub repository metadata inspection (github.repository.inspect). The host attaches the connected credential; it is never shown. Always start with action discover (no other fields) to check GitHub setup and get the next step. Actions: discover (no input) reports whether setup is missing, expired or ready for owner approval; request (repository owner/name) creates a pending owner approval; status (requestId) reports approval/use state; use (requestId, optional operationId) performs the approved single-use inspection; release (requestId) cancels a pending request or releases an unused approval. The workspace owner allows, denies or revokes only in Settings > GitHub; never ask for approval or secrets in chat. Request first, then ask the owner to review Settings > GitHub > Repository inspection approvals and use status before use. Only safe inspection outcomes, status and receipt IDs are returned.",
    options: { codemode: false },
    input: Schema.Struct({
      action: Schema.Literals(CREDENTIAL_CONSENT_ACTIONS),
      repository: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(140))),
      requestId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
      operationId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
    }),
    output: Schema.Struct({ message: Schema.String }),
    execute: async (input: CredentialConsentInput) => {
      const message = await execute(input)
      return { output: { message }, content: message }
    },
  }
}
