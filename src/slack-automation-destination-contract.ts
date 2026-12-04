import { z } from "zod"

const scopeID = z.string().min(1).max(256)

export const SLACK_DESTINATION_VERIFY_PATH = "/workspace/automation/slack-destination/verify"

export const slackDestinationExpectation = z.strictObject({
  expectedProfileID: scopeID,
  expectedBindingID: scopeID.nullable(),
  expectedRuleID: scopeID.nullable(),
  expectedRevision: z.number().int().positive().nullable(),
  expectedDestinationURL: z.string().max(512),
})

export type SlackDestinationExpectation = z.infer<typeof slackDestinationExpectation>
export interface SlackAutomationDestination {
  workspaceHost: string
  channelID: string
  rootTs: string
  url: string
}
