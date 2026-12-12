import type { ChatModelOption, SignInMethod } from "../runtime/opencode/provider-catalog"

// Only browser-safe fields. Never expose credential labels, metadata or errors.
export type AgentModel = ChatModelOption

export type AgentIntegration = {
  unavailable?: true
  id: string
  name: string
  methods: SignInMethod[]
  connections: { id: string; type: "key" | "oauth"; needsAuth?: true }[]
}

export type AgentOAuthAttempt = {
  attemptID: string
  url: string
  instructions: string
  mode: "auto" | "code"
  paste?: true
  time: { created: number; expires: number }
}

export type AgentOAuthStatus = { status: "pending" | "complete" | "failed" | "expired" }
