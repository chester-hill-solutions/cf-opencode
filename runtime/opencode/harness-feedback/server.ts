import { Plugin } from "@opencode/plugin"
import { Schema } from "effect"
import {
  FEEDBACK_CATEGORIES, FEEDBACK_DESCRIPTION_LIMIT, FEEDBACK_TITLE_LIMIT, HARNESS_FEEDBACK_REPORT_PATH,
  feedbackReport, type HarnessFeedbackReport,
} from "../../../src/harness-feedback-contract.ts"
import { readBoundedJsonResponse } from "../../../src/http-json.ts"

const receipt = Schema.Struct({
  issue: Schema.optional(Schema.Struct({
    url: Schema.String.check(Schema.isPattern(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*$/)),
    labeled: Schema.Boolean,
  })),
  reference: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
})

function reportMessage(status: number, body: unknown): string {
  const decoded = Schema.decodeUnknownOption(receipt)(body)
  const value = decoded._tag === "Some" ? decoded.value : undefined
  if ([200, 201].includes(status) && value?.issue) {
    const suffix = value.issue.labeled ? "" : " A maintainer needs to apply the harness-feedback label."
    return `Filed harness feedback at ${value.issue.url}.${suffix}`
  }
  const reference = value?.reference
  if (status === 409 && reference) {
    return `GitHub issue creation is unconfirmed. Give the operator this report reference: ${reference}.`
  }
  if (status === 429) return "The harness feedback rate limit was reached. Try again later."
  return "The harness could not file the report. Tell the operator what you found."
}

async function sendReport(origin: string, token: string, report: HarnessFeedbackReport, signal: AbortSignal): Promise<string> {
  try {
    const response = await fetch(`${origin}${HARNESS_FEEDBACK_REPORT_PATH}`, {
      method: "POST", redirect: "error", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(report), signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    })
    const result = await readBoundedJsonResponse(response, 4_096, 3_000).catch(() => undefined)
    return reportMessage(response.status, result)
  } catch { return "The harness could not confirm the report. Retry with the same title, category, and description." }
}

export default Plugin.define({
  id: "aboiteau-harness-feedback",
  async setup(ctx) {
    const { HARNESS_FEEDBACK_ORIGIN: origin, HARNESS_FEEDBACK_REPORT_TOKEN: token } = process.env
    if (!origin || !token) return
    await ctx.tool.transform(tools => {
      tools.add({
        name: "report_harness_feedback",
        description: "Report a reproducible Aboiteau harness bug, repeated workflow friction, or a concrete harness improvement. Include the expected and observed behavior in your own words. Use minimal synthetic details and leave out private repository information, credentials, customer data, and logs.",
        options: { codemode: false },
        input: Schema.Struct({
          category: Schema.Literals(FEEDBACK_CATEGORIES),
          title: Schema.String.check(Schema.isMaxLength(FEEDBACK_TITLE_LIMIT)),
          description: Schema.String.check(Schema.isMaxLength(FEEDBACK_DESCRIPTION_LIMIT)),
        }),
        output: Schema.Struct({ message: Schema.String }),
        execute: async (input, context) => {
          const report = feedbackReport(input)
          const message = report ? await sendReport(origin, token, report, context.signal) : "Provide a short title and a concrete description."
          return { output: { message }, content: message }
        },
      })
    })
  },
})
