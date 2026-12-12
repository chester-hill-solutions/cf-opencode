import { providerError, type ProviderRecord, type ProviderResult } from "./types"

const headers = { "cache-control": "no-store" }
const json = (body: unknown) => Response.json(body, { headers })
const stream = (frames: string[]) => new Response(frames.join(""), {
  headers: { ...headers, "content-type": "text/event-stream; charset=utf-8" },
})

function chatReply(record: ProviderRecord, result: ProviderResult, streaming: boolean) {
  const { id, alias: model, created } = record
  const { content, toolCalls, usage, finishReason } = result
  const base = { id, model, created }
  if (!streaming) {
    const message = { role: "assistant", content, tool_calls: toolCalls, refusal: null }
    return json({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finishReason }], usage })
  }
  function chunk(choices: unknown[], tokens?: ProviderResult["usage"]) {
    const payload = { ...base, object: "chat.completion.chunk", choices, ...(record.includeUsage && { usage: tokens ?? null }) }
    return "data: " + JSON.stringify(payload) + "\n\n"
  }
  const delta = { role: "assistant", content, tool_calls: toolCalls?.map((call, index) => ({ ...call, index })) }
  const frames = [
    chunk([{ index: 0, delta, finish_reason: null }]),
    chunk([{ index: 0, delta: {}, finish_reason: finishReason }]),
  ]
  if (record.includeUsage && usage) frames.push(chunk([], usage))
  frames.push("data: [DONE]\n\n")
  return stream(frames)
}

function responseOutput({ id, result, status }: ProviderRecord) {
  const calls = (result?.toolCalls ?? []).map((call, index) => ({
    type: "function_call" as const, id: "fc_" + id + "_" + index, call_id: call.id, status,
    name: call.function.name, arguments: call.function.arguments,
  }))
  if (typeof result?.content !== "string") return calls
  return [{
    type: "message" as const, id: "msg_" + id, status, role: "assistant",
    content: [{ type: "output_text", text: result.content, annotations: [], logprobs: [] }],
  }, ...calls]
}

function responseBody(record: ProviderRecord) {
  const { id, created, alias, status, background, store, result, error } = record
  const usage = result?.usage
  const reason = result?.finishReason === "content_filter" ? "content_filter" : "max_output_tokens"
  return {
    id, object: "response", created_at: created, model: alias, status, background, store,
    output: responseOutput(record), error: error ?? null,
    incomplete_details: status === "incomplete" ? { reason } : null,
    usage: usage ? {
      input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens, total_tokens: usage.total_tokens,
    } : null,
  }
}

type Emit = (type: string, data: Record<string, unknown>) => void
function itemEvents(emit: Emit, item: ReturnType<typeof responseOutput>[number], output_index: number) {
  const ids = { output_index, item_id: item.id }
  if (item.type === "message") {
    const indices = { ...ids, content_index: 0 }
    const part = item.content[0]
    if (!part) return
    emit("response.output_item.added", { output_index, item: { ...item, status: "in_progress", content: [] } })
    emit("response.content_part.added", { ...indices, part: { ...part, text: "" } })
    emit("response.output_text.delta", { ...indices, delta: part.text, logprobs: [] })
    emit("response.output_text.done", { ...indices, text: part.text, logprobs: [] })
    emit("response.content_part.done", { ...indices, part })
  } else {
    emit("response.output_item.added", { output_index, item: { ...item, status: "in_progress", arguments: "" } })
    emit("response.function_call_arguments.delta", { ...ids, delta: item.arguments })
    emit("response.function_call_arguments.done", { ...ids, name: item.name, arguments: item.arguments })
  }
  emit("response.output_item.done", { output_index, item })
}

/** Buffered compatibility stream. Emit the actual completed payload once per item. */
function responseStream(response: ReturnType<typeof responseBody>) {
  const frames: string[] = []
  const emit: Emit = (type, data) => {
    const frame = { type, sequence_number: frames.length, ...data }
    frames.push("event: " + type + "\ndata: " + JSON.stringify(frame) + "\n\n")
  }
  const start = { ...response, status: "in_progress", output: [], usage: null, error: null, incomplete_details: null }
  emit("response.created", { response: start })
  emit("response.in_progress", { response: start })
  response.output.forEach((item, index) => itemEvents(emit, item, index))
  emit("response." + response.status, { response })
  return stream(frames)
}

function pending(record: ProviderRecord) {
  return record.status === "in_progress" || record.status === "queued"
}

function hasChatResult(record: ProviderRecord): record is ProviderRecord & { result: ProviderResult } {
  return Boolean(record.result && record.status !== "failed")
}

export function serializeProviderReply(record: ProviderRecord, streaming: boolean): Response {
  if (pending(record) && (streaming || record.kind === "chat")) {
    return providerError(409, "request_in_progress", "This request is still running.")
  }
  if (record.status === "cancelled" && (streaming || record.kind === "chat")) {
    return providerError(409, "request_cancelled", "This request was cancelled.")
  }
  if (record.kind === "chat") {
    if (!hasChatResult(record)) return providerError(502, "generation_failed", "The request failed.")
    return chatReply(record, record.result, streaming)
  }
  const response = responseBody(record)
  return streaming ? responseStream(response) : json(response)
}
