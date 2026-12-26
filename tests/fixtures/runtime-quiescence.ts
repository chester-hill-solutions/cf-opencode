import type { RuntimeQuiescenceClient } from "../../src/runtime-quiescence"

export type ClientOptions = {
  wait?: () => Promise<void>
  session?: unknown
  context?: unknown
  inbox?: unknown
  permissions?: unknown
  forms?: unknown
  formDetails?: Record<string, unknown>
  fail?: string
  afterWait?: () => void
}

export function fakeClient(options: ClientOptions = {}) {
  const calls: string[] = []
  const requireWait = () => {
    if (options.afterWait && !waitFinished) throw new Error("native work not drained")
  }
  let waitFinished = false
  const client = {
    experimental: { session: { wait: async (_input: unknown, requestOptions?: { signal?: AbortSignal }) => {
      calls.push("wait")
      if (!requestOptions?.signal) throw new Error("missing timeout signal")
      if (options.fail === "wait") throw new Error("wait failed")
      await options.wait?.()
      options.afterWait?.()
      waitFinished = true
    } } },
    session: {
      get: async () => { calls.push("session.get"); requireWait(); if (options.fail === "session") throw new Error("session failed"); return options.session ?? { id: "ses_1", location: { directory: "/workspace" } } },
      context: async () => { calls.push("context"); requireWait(); if (options.fail === "context") throw new Error("context failed"); return options.context ?? [{ id: "msg1", type: "assistant", time: { created: 1 }, content: [{ type: "text", text: "hello" }] }] },
      inbox: { list: async () => { calls.push("inbox"); requireWait(); if (options.fail === "inbox") throw new Error("inbox failed"); return options.inbox ?? [] } },
      form: {
        list: async () => { calls.push("forms.list"); requireWait(); if (options.fail === "forms") throw new Error("forms failed"); return options.forms ?? [] },
        get: async ({ formID }: { formID: string }) => { calls.push(`forms.get:${formID}`); requireWait(); if (options.fail === "form.get") throw new Error("form failed"); return options.formDetails?.[formID] ?? { id: formID, sessionID: "ses_1", state: { status: "answered" } } },
      },
    },
    permission: { request: { list: async () => {
      calls.push("permissions")
      requireWait()
      if (options.fail === "permissions") throw new Error("permissions failed")
      return options.permissions ?? { data: [] }
    } } },
  } as unknown as RuntimeQuiescenceClient
  return { client, calls }
}
