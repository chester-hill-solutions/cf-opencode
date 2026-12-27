import { z } from "zod"
import { assistantValid, messagePolicy as policy } from "../blood/api-channel-routes"
import { workBackend as backend } from "../blood/api-work"

const name = z.string().regex(new RegExp(policy.name))
const callID = z.string().regex(new RegExp(policy.callID))
const role = z.enum(policy.roles)
const text = z.string().max(policy.textMax)
const parameters = z.looseObject({ type: z.literal(policy.parameters) })
const definition = {
  name, description: text.optional(), parameters: parameters.optional(), strict: z.boolean().nullable().optional(),
}
const invocation = z.strictObject({
  id: callID, type: z.literal(policy.function), function: z.strictObject({ name, arguments: text }),
})
const auto = z.enum(policy.choices)
export const chatTools = z.array(z.strictObject({
  type: z.literal(policy.function), function: z.strictObject(definition),
})).max(policy.toolsMax)
export const responseTools = z.array(z.strictObject({
  type: z.literal(policy.function), ...definition,
})).max(policy.toolsMax)
export const chatChoice = z.union([auto, z.strictObject({
  type: z.literal(policy.function), function: z.strictObject({ name }),
})])
export const responseChoice = z.union([auto, z.strictObject({ type: z.literal(policy.function), name })])

const chatText = z.union([text, z.array(z.strictObject({ type: z.literal(policy.chatText), text })).min(policy.partsMin).max(policy.partsMax)])
const assistant = z.strictObject({
  role: z.literal(policy.assistant), content: chatText.nullish(), name: name.optional(),
  tool_calls: z.array(invocation).max(policy.callsMax).optional(), refusal: z.null().optional(), parsed: z.null().optional(),
}).refine(message => {
  const content = typeof message.content === "string" || Array.isArray(message.content)
  // Preserve the original short circuit, including inherited getters.
  return assistantValid(content, !content && !!message.tool_calls?.length)
})
  .transform(({ parsed: _parsed, ...message }) => message)
export const chatMessages = z.array(z.union([
  assistant,
  z.strictObject({ role: z.enum(policy.chatRoles), content: chatText, name: name.optional() }),
  z.strictObject({ role: z.literal(policy.tool), tool_call_id: callID, content: chatText }),
])).min(policy.messagesMin).max(policy.messagesMax)

const inputText = z.strictObject({ type: z.literal(policy.inputText), text })
const outputText = z.strictObject({
  type: z.literal(policy.outputText), text, annotations: z.array(z.never()).optional(), logprobs: z.array(z.never()).optional(),
})
const itemMeta = {
  id: z.string().min(policy.idMin).max(policy.idMax).optional(), status: z.enum(policy.statuses).optional(),
}
const responseItem = z.union([
  z.strictObject({
    ...itemMeta, type: z.literal(policy.message).optional(), role,
    content: z.union([text, z.array(z.union([inputText, outputText])).min(policy.partsMin).max(policy.partsMax)]),
  }),
  z.strictObject({ ...itemMeta, type: z.literal(policy.call), call_id: callID, name, arguments: text, parsed_arguments: z.null().optional() }),
  z.strictObject({
    ...itemMeta, type: z.literal(policy.result), call_id: callID,
    output: z.union([text, z.array(inputText).min(policy.partsMin).max(policy.partsMax)]),
  }),
])
export const responseInput = z.union([text, z.array(responseItem).min(policy.messagesMin).max(policy.messagesMax)])
export type Message = z.infer<typeof chatMessages>[number]

export function responseMessages(input: z.infer<typeof responseInput>, instructions?: string | null): Message[] {
  return backend.providerResponseMessages<Message>(input, instructions)
}

/** No orphan, replayed or unresolved client tools may be forwarded for another turn. */
export function completeHistory(messages: Message[]): boolean {
  return backend.providerCompleteHistory(messages)
}

/** Only a user-level text prompt crosses the agent boundary. No role controls the agent policy. */
export function agentPrompt(messages: Message[]): string | undefined {
  return backend.providerAgentPrompt(messages) ?? undefined
}
