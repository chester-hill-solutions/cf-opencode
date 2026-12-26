import { callJson, wasm } from "./runtime.js"

export interface ConversationInternetConstantsJson {
  policyLabel: string
  brokerLabel: string
  caPath: string
  filteredEntrypoint: string[]
  filterHandler: string
  brokerHandler: string
  httpsHost: string
  brokerEnvKey: string
  supportError: string
  filterError: string
  brokerError: string
  policyChangedError: string
  brokerRunningError: string
  browserRequiredError: string
  cannotVerifyError: string
  restartRequiredError: string
}

export interface ConversationInternetKeyPlanJson {
  workspace: boolean
  broker: boolean
  providerAccount: boolean
  agent: { tenantID: string; agentID: string } | null
}

export interface ConversationInternetBrowserPlanJson {
  action: "unchanged" | "strip" | "error"
  error: string
  keys: string[]
}

export interface ConversationInternetErrorJson {
  error: string
}

export interface ConversationInternetStartupPlanJson {
  action: "broker" | "unchanged" | "restricted"
  hasOff: boolean
  policyLabel: string
  enableInternet: boolean
  entrypoint: string[]
}

export interface ConversationInternetFilterPlanJson {
  error: string
  handler: string
  httpsHost: string
  effects: string[]
}

export interface ConversationInternetBrokerGateJson {
  error: string
  handler: string
  envKey: string
  brokerLabel: string
  enableInternet: boolean
}

export interface ConversationInternetRunningGateJson {
  action: "return_false" | "inspect"
}

export interface ConversationInternetRunningVerifyJson {
  error: string
  hashRequired: boolean
}

export interface ConversationInternetLabelMismatchJson {
  mismatch: boolean
}

export const conversationInternetBackend = {
  conversationInternetConstants(): ConversationInternetConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.conversation_internet_constants(p, l, o, ol))
  },
  conversationInternetKeyPlan(input: { key: unknown }): ConversationInternetKeyPlanJson {
    return callJson({ key: input.key === undefined ? null : input.key },
      (p, l, o, ol) => wasm.conversation_internet_key_plan(p, l, o, ol))
  },
  conversationInternetBrowserPlan(input: {
    envPresent: boolean
    envKeys: string[]
    required: unknown
    names: string[]
  }): ConversationInternetBrowserPlanJson {
    return callJson({ ...input, required: input.required === undefined ? null : input.required },
      (p, l, o, ol) => wasm.conversation_internet_browser_plan(p, l, o, ol))
  },
  conversationInternetSupportGate(input: {
    containerPresent: boolean
    hosted: boolean
    inspectIsFunction: boolean
  }): ConversationInternetErrorJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_internet_support_gate(p, l, o, ol))
  },
  conversationInternetStartupPlan(input: { broker: boolean; policies: unknown }): ConversationInternetStartupPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_internet_startup_plan(p, l, o, ol))
  },
  conversationInternetFilterPlan(input: {
    handlerIsFunction: boolean
    interceptAll: boolean
    interceptHttps: boolean
  }): ConversationInternetFilterPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_internet_filter_plan(p, l, o, ol))
  },
  conversationInternetBrokerGate(input: {
    token: unknown
    policyCount: number
    handlerIsFunction: boolean
    interceptOutboundHttp: boolean
  }): ConversationInternetBrokerGateJson {
    const facts = { ...input, token: input.token === undefined ? null : input.token }
    if (typeof facts.token === "string") facts.token = Boolean(facts.token)
    return callJson(facts,
      (p, l, o, ol) => wasm.conversation_internet_broker_gate(p, l, o, ol))
  },
  conversationInternetBrokerVerifyGate(input: { policyCount: number }): ConversationInternetErrorJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_internet_broker_verify_gate(p, l, o, ol))
  },
  conversationInternetRunningGate(input: {
    containerPresent: boolean
    running: boolean
    inspectPresent: boolean
  }): ConversationInternetRunningGateJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_internet_running_gate(p, l, o, ol))
  },
  conversationInternetRunningVerify(input: { currentTruthy: boolean; policyCount: number }): ConversationInternetRunningVerifyJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_internet_running_verify(p, l, o, ol))
  },
  conversationInternetLabelMismatch(input: {
    observedPresent: boolean
    observed: unknown
    expectedPresent: boolean
    expected: string
  }): ConversationInternetLabelMismatchJson {
    return callJson({ ...input, observed: input.observed === undefined ? null : input.observed },
      (p, l, o, ol) => wasm.conversation_internet_label_mismatch(p, l, o, ol))
  },
}
