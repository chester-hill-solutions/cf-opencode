import { z } from "zod"
import { backend } from "../blood/backend"

const name = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const callID = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
const role = z.enum(["developer", "system", "assistant", "user"])
const text = z.string().max(65_536)
const parameters = z.looseObject({ type: z.literal("object") })
const definition = {
  name, description: text.optional(), parameters: parameters.optional(), strict: z.boolean().nullable().optional(),
}
const invocation = z.strictObject({
  id: callID, type: z.literal("function"), function: z.strictObject({ name, arguments: text }),
})
const auto = z.enum(["none", "auto", "required"])
export const chatTools = z.array(z.strictObject({
  type: z.literal("function"), function: z.strictObject(definition),
})).max(128)
export const responseTools = z.array(z.strictObject({
  type: z.literal("function"), ...definition,
})).max(128)
export const chatChoice = z.union([auto, z.strictObject({
  type: z.literal("function"), function: z.strictObject({ name }),
})])
export const responseChoice = z.union([auto, z.strictObject({ type: z.literal("function"), name })])

const chatText = z.union([text, z.array(z.strictObject({ type: z.literal("text"), text })).min(1).max(128)])
const assistant = z.strictObject({
  role: z.literal("assistant"), content: chatText.nullish(), name: name.optional(),
  tool_calls: z.array(invocation).max(128).optional(), refusal: z.null().optional(), parsed: z.null().optional(),
}).refine(message => typeof message.content === "string" || Array.isArray(message.content) || message.tool_calls?.length)
  .transform(({ parsed: _parsed, ...message }) => message)
export const chatMessages = z.array(z.union([
  assistant,
  z.strictObject({ role: z.enum(["developer", "system", "user"]), content: chatText, name: name.optional() }),
  z.strictObject({ role: z.literal("tool"), tool_call_id: callID, content: chatText }),
])).min(1).max(512)

const inputText = z.strictObject({ type: z.literal("input_text"), text })
const outputText = z.strictObject({
  type: z.literal("output_text"), text, annotations: z.array(z.never()).optional(), logprobs: z.array(z.never()).optional(),
})
const itemMeta = {
  id: z.string().min(1).max(256).optional(), status: z.enum(["completed", "incomplete"]).optional(),
}
const responseItem = z.union([
  z.strictObject({
    ...itemMeta, type: z.literal("message").optional(), role,
    content: z.union([text, z.array(z.union([inputText, outputText])).min(1).max(128)]),
  }),
  z.strictObject({ ...itemMeta, type: z.literal("function_call"), call_id: callID, name, arguments: text, parsed_arguments: z.null().optional() }),
  z.strictObject({
    ...itemMeta, type: z.literal("function_call_output"), call_id: callID,
    output: z.union([text, z.array(inputText).min(1).max(128)]),
  }),
])
export const responseInput = z.union([text, z.array(responseItem).min(1).max(512)])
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
