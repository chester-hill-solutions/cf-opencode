import { callJson, callOut, wasm } from "./runtime.js"

export interface WorkRunTransferReplyJson {
  status: number
  cacheControl: string
  body: string
  allow: string
}

export interface WorkRunTransferActionReplyJson extends WorkRunTransferReplyJson {
  action: "proceed" | "reply" | "recipient" | "operator"
}

export interface WorkRunTransferRoutePlanBaseJson extends WorkRunTransferReplyJson {
  route: string
  id: string
  recipient: boolean
  requiredMethod: string
}

export type WorkRunTransferRoutePlanJson =
  | { action: "pass"; route: ""; id: ""; recipient: false; requiredMethod: ""; status: 0; cacheControl: ""; body: ""; allow: "" }
  | (WorkRunTransferReplyJson & {
      action: "reply" | "method_not_allowed"
      route: string
      id: string
      recipient: boolean
      requiredMethod: string
    })
  | (WorkRunTransferReplyJson & {
      action: "authenticate"
      route: "preview" | "create" | "offer" | "result" | "claim" | "list"
      id: string
      recipient: boolean
      requiredMethod: "GET" | "POST"
    })

export interface WorkRunTransferRecipientPlanJson {
  branch: string
  hashRequired: boolean
}

export interface WorkRunTransferSourceStatusJson {
  action: "unavailable" | "throw" | "parse"
  error: string
}

export interface WorkRunTransferVerifyJson {
  action: string
  error: string
}

export interface WorkRunTransferSameOfferJson {
  same: boolean
}

export interface WorkRunTransferOwnedJson {
  owned: boolean
}

export interface WorkRunTransferOwnedInput {
  claimedAtNull: boolean
  claimedTenantID: string | null
  claimedUserID: string | null
  recipientTenantID: string
  recipientUserID: string
}

export const workRunTransferRouteBackend = {
  workRunTransferRoutePlan(input: {
    pathname: string
    hasQuery: boolean
    method: string
    tenancy: boolean
    secret: string
  }): WorkRunTransferRoutePlanJson {
    const facts = { ...input }
    if (typeof facts.secret === "string") facts.secret = "x".repeat(Math.min(facts.secret.length, 32))
    return callJson(facts, wasm.work_run_transfer_route_plan)
  },
  workRunTransferAuthGate(input: {
    recipient: boolean
    kind: string
    token: string
  }): WorkRunTransferActionReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_auth_gate(p, l, o, ol))
  },
  workRunTransferRecipientPlan(input: { routeKind: string }): WorkRunTransferRecipientPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_recipient_plan(p, l, o, ol))
  },
  workRunTransferClaimRequestGate(input: {
    routeKind: string
    hasBody: boolean
    hashPresent: boolean
  }): WorkRunTransferActionReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_claim_request_gate(p, l, o, ol))
  },
  workRunTransferRequestGate(input: {
    routeKind: string
    valid: boolean
  }): WorkRunTransferActionReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_request_gate(p, l, o, ol))
  },
  workRunTransferSourceStatus(input: { status: number; ok: boolean }): WorkRunTransferSourceStatusJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_source_status(p, l, o, ol))
  },
  workRunTransferSourceVerify(input: {
    turnIDMatches: boolean
    hashPresent: boolean
    expectedHash: string
    actualHash: string
  }): WorkRunTransferVerifyJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_source_verify(p, l, o, ol))
  },
  workRunTransferSnapshotVerify(input: {
    valid: boolean
    hashPresent: boolean
    expectedHash: string
    actualHash: string
  }): WorkRunTransferVerifyJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_snapshot_verify(p, l, o, ol))
  },
  workRunTransferUnavailableReply(): WorkRunTransferReplyJson {
    return JSON.parse(callOut((out, outLength) =>
      wasm.work_run_transfer_unavailable_reply(out, outLength))) as WorkRunTransferReplyJson
  },
  workRunTransferDisabledReply(): WorkRunTransferReplyJson {
    return JSON.parse(callOut((out, outLength) =>
      wasm.work_run_transfer_disabled_reply(out, outLength))) as WorkRunTransferReplyJson
  },
  workRunTransferPreviewReply(input: {
    snapshotPresent: boolean
    snapshot: unknown
  }): WorkRunTransferReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_preview_reply(p, l, o, ol))
  },
  workRunTransferCreateSourceGate(input: {
    snapshotPresent: boolean
    snapshotReplySHA256: string
    expectedReplySHA256: string
  }): WorkRunTransferActionReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_create_source_gate(p, l, o, ol))
  },
  workRunTransferOfferReceipt(input: {
    record: unknown
    status: number
  }): WorkRunTransferReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_offer_receipt(p, l, o, ol))
  },
  workRunTransferSameOffer(input: {
    record: unknown
    input: unknown
    recipientSHA256: string
  }): boolean {
    const result = callJson<WorkRunTransferSameOfferJson>(input,
      (p, l, o, ol) => wasm.work_run_transfer_same_offer(p, l, o, ol))
    return result.same
  },
  workRunTransferOfferReplay(input: {
    record: unknown
    input: unknown
    recipientSHA256: string
  }): WorkRunTransferReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_offer_replay(p, l, o, ol))
  },
  workRunTransferOfferInsertReply(input: {
    record: unknown
    input: unknown
    recipientSHA256: string
    requestedID: string
  }): WorkRunTransferReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_offer_insert_reply(p, l, o, ol))
  },
  workRunTransferOfferReply(input: {
    present: boolean
    verified: boolean
    id: string
    expiresAt: number
    claimedAt: unknown
    source: unknown
    reply: unknown
  }): WorkRunTransferReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_offer_reply(p, l, o, ol))
  },
  workRunTransferOwned(input: WorkRunTransferOwnedInput): boolean {
    const result = callJson<WorkRunTransferOwnedJson>(input,
      (p, l, o, ol) => wasm.work_run_transfer_owned(p, l, o, ol))
    return result.owned
  },
  workRunTransferResultGate(input: {
    present: boolean
    claimedAtNull: boolean
    claimedTenantID: string | null
    claimedUserID: string | null
    recipientTenantID: string
    recipientUserID: string
  }): WorkRunTransferActionReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_result_gate(p, l, o, ol))
  },
  workRunTransferResultReply(input: {
    present: boolean
    claimedAtNull: boolean
    claimedTenantID: string | null
    claimedUserID: string | null
    recipientTenantID: string
    recipientUserID: string
    verified: boolean
    id: string
    claimedAt: unknown
    source: unknown
    reply: unknown
  }): WorkRunTransferReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_result_reply(p, l, o, ol))
  },
  workRunTransferListReply(input: { results: unknown[] }): WorkRunTransferReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.work_run_transfer_list_reply(p, l, o, ol))
  },
}
