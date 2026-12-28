import { credentialSnapshot } from "./device-credentials.js"
import { callJson, callOut, wasm } from "./runtime.js"

// Blood checks UTF-16 length and CR/LF. A single newline represents any
// forbidden line break; otherwise only the bounded length matters.
function peerFacts<T extends { peerToken: unknown }>(input: T) {
  const facts = credentialSnapshot(input)
  const token = facts.peerToken
  if (typeof token === "string") facts.peerToken = /[\r\n]/.test(token) ? "\n" : "x".repeat(Math.min(token.length, 4097))
  return facts
}

export interface RepositoryImportConstantsJson {
  importPath: string
  timeoutMs: number
  maxResponseBytes: number
  readTimeoutMs: number
}

export interface RepositoryImportStatusGateJson {
  action: "parse" | "cancel"
  errorKind: string
  detail: string
}

export interface RepositoryImportValidJson {
  valid: boolean
}

export interface RepositoryImportParseResponseJson {
  ok: boolean
  errorKind: string
  detail: string
  responseJson: string
}

export interface RepositoryImportMatchJson {
  matches: boolean
}

export interface RepositoryImportStateGateJson {
  action: "done" | "error" | "verify_identity" | "request"
  errorKind: string
  detail: string
  expectedInput: string
  revisionID: string
  mismatchDetail: string
  bindingJson: string
}

export interface RepositoryImportIdentityGateJson {
  action: "error" | "verify_identity"
  errorKind: string
  detail: string
  expectedInput: string
  revisionID: string
  mismatchDetail: string
}

export interface RepositoryImportReceiptGateJson {
  action: "error" | "verify_identity"
  errorKind: string
  detail: string
  expectedInput: string
  revisionID: string
  mismatchDetail: string
  receiptJson: string
  identityJson: string
}

export interface RepositoryImportRequestPlanJson {
  ok: boolean
  path: string
  method: "POST"
  authorization: string
  contentType: string
  body: string
  timeoutMs: number
  redirect: "manual"
  maxResponseBytes: number
  readTimeoutMs: number
}

export interface RepositoryImportRevisionInputJson {
  ok: boolean
  inputJson: string
}

export interface RepositoryImportRevisionIdJson {
  ok: boolean
  revisionID: string
}

export interface RepositoryImportVerifyJson {
  ok: boolean
  detail: string
  revisionID: string
}

export interface RepositoryImportPersistGateJson {
  ok: boolean
  errorKind: string
  detail: string
}

export const repositoryImportBackend = {
  repositoryImportConstants(): RepositoryImportConstantsJson {
    return JSON.parse(callOut((out, outLength) =>
      wasm.repository_import_constants(0, 0, out, outLength))) as RepositoryImportConstantsJson
  },
  repositoryImportStatusGate(input: { status: number }): RepositoryImportStatusGateJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_import_status_gate(p, l, o, ol))
  },
  repositoryImportValidScope(input: { tenantID: unknown; conversationID: unknown }): RepositoryImportValidJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_import_valid_scope(p, l, o, ol))
  },
  repositoryImportValidPeerToken(input: { peerToken: unknown }): RepositoryImportValidJson {
    return callJson(peerFacts(input), wasm.repository_import_valid_peer_token)
  },
  repositoryImportParseResponse(input: { value: unknown }): RepositoryImportParseResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_import_parse_response(p, l, o, ol))
  },
  repositoryImportMatchesScope(input: {
    imported: unknown; binding: unknown; tenantID: unknown; conversationID: unknown
  }): RepositoryImportMatchJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_import_matches_scope(p, l, o, ol))
  },
  repositoryImportStateGate(input: {
    bindingPresent: boolean
    binding: unknown
    importPresent: boolean
    importIdentity: unknown
    importerPresent: boolean
    tenantID: unknown
    conversationID: unknown
    peerToken: unknown
  }): RepositoryImportStateGateJson {
    return callJson(peerFacts(input), wasm.repository_import_state_gate)
  },
  repositoryImportIdentityGate(input: { binding: unknown; identity: unknown }): RepositoryImportIdentityGateJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_import_identity_gate(p, l, o, ol))
  },
  repositoryImportReceiptGate(input: {
    imported: unknown; binding: unknown; tenantID: unknown; conversationID: unknown
  }): RepositoryImportReceiptGateJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_import_receipt_gate(p, l, o, ol))
  },
  repositoryImportRequestPlan(input: {
    tenantID: string; conversationID: string; peerToken: string; binding: unknown
  }): RepositoryImportRequestPlanJson {
    const facts = credentialSnapshot(input)
    const token = facts.peerToken
    if (typeof token === "string") facts.peerToken = ""
    const plan = callJson<RepositoryImportRequestPlanJson>(facts, wasm.repository_import_request_plan)
    if (plan.ok && typeof token === "string") plan.authorization += token
    return plan
  },
  repositoryImportRevisionInput(input: {
    binding: unknown; commit: string; tree: string; snapshotSHA256: string
  }): RepositoryImportRevisionInputJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_import_revision_input(p, l, o, ol))
  },
  repositoryImportRevisionId(input: { digestHex: string }): RepositoryImportRevisionIdJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_import_revision_id(p, l, o, ol))
  },
  repositoryImportVerifyRevision(input: {
    digestHex: string; revisionID: string; mismatchDetail: string
  }): RepositoryImportVerifyJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_import_verify_revision(p, l, o, ol))
  },
  repositoryImportPersistGate(input: { acknowledged: boolean }): RepositoryImportPersistGateJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_import_persist_gate(p, l, o, ol))
  },
}
