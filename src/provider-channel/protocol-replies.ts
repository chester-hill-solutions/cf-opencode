import { workBackend as backend } from "../blood/api-work"
import { providerError, type ProviderRecord } from "./types"

type ReplyDescriptor =
  | { kind: "error"; status: number; code: string; message: string }
  | { kind: "json"; body: unknown }
  | { kind: "stream"; text: string }

export function serializeProviderReply(record: ProviderRecord, streaming: boolean): Response {
  const reply = backend.providerSerializeReply<ReplyDescriptor>({ record, streaming })
  if (reply.kind === "error") return providerError(reply.status, reply.code, reply.message)
  if (reply.kind === "json") {
    return Response.json(reply.body, { headers: { "cache-control": "no-store" } })
  }
  return new Response(reply.text, {
    headers: { "cache-control": "no-store", "content-type": "text/event-stream; charset=utf-8" },
  })
}
