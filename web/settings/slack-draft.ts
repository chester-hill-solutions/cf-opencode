import type { SlackAccessView, SlackPolicy } from "../../src/slack-policy"

export type EditableView = Extract<SlackAccessView, { policy: SlackPolicy }>

export function slackSelection(view: EditableView, draft: SlackPolicy): SlackPolicy {
  if (draft.mode === "disabled") return { mode: "disabled", channelIDs: [], userIDs: [], allowDMs: false }
  const selected = view.channels.filter(channel =>
    draft.channelIDs.includes(channel.id) && (!channel.dm || draft.allowDMs))
  return {
    mode: draft.mode,
    channelIDs: selected.map(item => item.id).sort(),
    userIDs: draft.mode === "selected" ? [...draft.userIDs].sort() : [],
    allowDMs: selected.some(channel => channel.dm),
  }
}

export function slackIssue(view: EditableView, draft: SlackPolicy) {
  if (draft.mode === "disabled") return
  const policy = slackSelection(view, draft)
  if (policy.channelIDs.length < 1) return "Choose a bound channel or direct message. To stop Slack access, choose Off."
  if (policy.channelIDs.length > 100) return "Choose up to 100 channels and direct messages."
  if (policy.mode === "selected" && !policy.userIDs.length) return "Choose at least one Slack member."
  if (policy.userIDs.length > 100) return "Choose up to 100 Slack members."
  if (draft.allowDMs && !policy.allowDMs) return "Choose a bound direct message or turn off direct messages."
  return undefined
}

export function slackEdited(view: EditableView, draft: SlackPolicy) {
  return JSON.stringify(slackSelection(view, draft)) !== JSON.stringify(slackSelection(view, view.policy))
}

export function coverage(view: EditableView, policy: SlackPolicy) {
  const permitted = view.channels.filter(item => view.teamAllowed && item.allowed && policy.channelIDs.includes(item.id))
  const direct = permitted.filter(channel => channel.dm)
  return { channels: permitted.length - direct.length, direct: direct.length }
}
