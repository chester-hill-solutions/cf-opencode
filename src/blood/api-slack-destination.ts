import type { SlackDestinationExpectation } from "../slack-automation-destination-contract.js"
import { callJson, wasm } from "./runtime.js"

interface Thread { workspaceHost: string; channelID: string; rootTs: string }
interface Scope { profileID: string; bindingID: string | null }
export type SlackDestinationConfig = Scope & Thread & { conversationKey: string; teamID: string }

function fields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function text(value: unknown) {
  return typeof value === "string" ? value : undefined
}

// JSON quoting keeps arbitrary UTF-16 IDs distinct, including lone surrogates.
function escaped(value: unknown) {
  return typeof value === "string" ? JSON.stringify(value).slice(1, -1) : undefined
}

function opaque(value: unknown) {
  return value === null ? null : escaped(value)
}

interface Results { config: boolean; url: string; identity: boolean; permalink: boolean }
function invoke<K extends keyof Results>(step: K, facts: Record<string, unknown>): Results[K] {
  return callJson({ step, ...facts }, (p, l, o, ol) => wasm.slack_destination(p, l, o, ol))
}

function nullableText(value: unknown) {
  return value === null ? null : text(value)
}

export const slackDestinationBackend = {
  slackDestinationConfig(value: unknown, key: string, scope: Scope): SlackDestinationConfig | undefined {
    const raw = fields(value)
    const conversationKey = text(raw.conversationKey)
    const profileID = text(raw.profileID)
    const bindingID = nullableText(raw.bindingID)
    const teamID = text(raw.teamID)
    const workspaceHost = text(raw.workspaceHost)
    const channelID = text(raw.channelID)
    const rootTs = text(raw.rootTs)
    if (conversationKey === undefined || profileID === undefined || bindingID === undefined || teamID === undefined ||
      workspaceHost === undefined || channelID === undefined || rootTs === undefined) return
    if (!invoke("config", {
      fields: Object.keys(raw).length, key, conversationKey, profileID: opaque(profileID), bindingID: opaque(bindingID),
      profileLength: profileID.length, bindingLength: bindingID?.length, teamID, workspaceHost, channelID, rootTs,
      scope: { profileID: opaque(scope.profileID), bindingID: opaque(scope.bindingID) },
    })) return
    return { conversationKey, profileID, bindingID, teamID, workspaceHost, channelID, rootTs }
  },
  slackDestinationURL({ workspaceHost, channelID, rootTs }: Thread) {
    const url = invoke("url", {
      workspaceHost: escaped(workspaceHost), channelID: escaped(channelID), rootTs: escaped(rootTs),
    })
    return JSON.parse(`"${url}"`) as string
  },
  slackDestinationIdentity(value: unknown, target: SlackDestinationConfig, botUserID?: string) {
    const raw = fields(value)
    return invoke("identity", {
      ok: raw.ok === true, team: escaped(raw.team_id), url: escaped(raw.url), bot: text(raw.bot_id),
      user: escaped(raw.user_id), expectedUser: escaped(botUserID || undefined),
      teamID: escaped(target.teamID), workspaceHost: escaped(target.workspaceHost),
    })
  },
  slackDestinationPermalink(value: unknown, target: SlackDestinationConfig) {
    const raw = fields(value)
    return invoke("permalink", {
      ok: raw.ok === true, channel: escaped(raw.channel), permalink: escaped(raw.permalink),
      channelID: escaped(target.channelID), workspaceHost: escaped(target.workspaceHost), rootTs: escaped(target.rootTs),
    })
  },
}

function units(value: unknown) {
  if (value === null) return -1
  return typeof value === "string" ? value.length : -2
}

// Restricted to the result of JSON.parse. Bind numeric -1 separately
// from the null sentinel so malformed revisions cannot pass as null.
export function destinationExpectation(value: unknown): value is SlackDestinationExpectation {
  const raw = fields(value)
  const revision = raw.expectedRevision
  return Boolean(wasm.slack_destination_expectation(
    Object.keys(raw).length, units(raw.expectedProfileID), units(raw.expectedBindingID), units(raw.expectedRuleID),
    revision === null ? -1 : typeof revision === "number" && revision !== -1 ? revision : -2,
    units(raw.expectedDestinationURL),
  ))
}
