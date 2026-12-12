export interface SlackPolicy { mode: "disabled" | "members" | "selected"; channelIDs: string[]; userIDs: string[]; allowDMs: boolean }
export type SlackAccessView = { role: "unlinked" | "restricted" } | {
  role: "owner" | "admin"
  teamID: string
  revision: string
  configured: boolean
  channels: { id: string; dm: boolean; allowed: boolean }[]
  userLimit: boolean
  teamAllowed: boolean
  policy: SlackPolicy
}
