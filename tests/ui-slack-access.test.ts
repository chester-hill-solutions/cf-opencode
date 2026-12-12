import { expect, test } from "bun:test"
import { coverage, slackEdited, slackIssue, slackSelection, type EditableView } from "../web/settings/slack-draft"

const view: EditableView = {
  revision: "initial", role: "admin", teamID: "T1", teamAllowed: true, userLimit: false, configured: false,
  channels: [{ id: "C1", dm: false, allowed: true }, { id: "C2", dm: false, allowed: false }, { id: "D1", dm: true, allowed: true }],
  policy: { mode: "members", channelIDs: ["C1"], userIDs: [], allowDMs: false },
}

test("Slack review only considers linked conversations and demands explicit DM selection", () => {
  const draft = { ...view.policy, channelIDs: ["C1", "C2", "D1", "C-foreign"], allowDMs: true }
  const policy = slackSelection(view, draft)
  expect(policy.channelIDs).toEqual(["C1", "C2", "D1"])
  expect(coverage(view, policy)).toEqual({ channels: 1, direct: 1 })
  expect(coverage({ ...view, teamAllowed: false }, policy)).toEqual({ channels: 0, direct: 0 })
  expect(slackSelection(view, { ...draft, allowDMs: false }).channelIDs).toEqual(["C1", "C2"])
  expect(slackIssue(view, { ...view.policy, allowDMs: true })).toContain("direct message")
  expect(slackIssue(view, { ...view.policy, channelIDs: ["D1"] })).toContain("Choose")
})

test("empty people selection never falls back to all members, and Off removes hidden selections", () => {
  expect(slackIssue(view, { ...view.policy, mode: "selected" })).toContain("Slack member")
  const selected = { ...view.policy, mode: "selected" as const, userIDs: ["U1"] }
  expect(slackIssue(view, selected)).toBeUndefined()
  expect(slackEdited(view, selected)).toBe(true)
  expect(slackEdited(view, { ...selected, mode: "members" })).toBe(false)
  expect(slackSelection(view, { ...selected, mode: "disabled" })).toEqual({
    mode: "disabled", channelIDs: [], userIDs: [], allowDMs: false,
  })
})
