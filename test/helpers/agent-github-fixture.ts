import { expect, vi } from "vitest"
import type { Env } from "../../src/env"
import type { AgentRef } from "../../src/tenancy"
import { githubConnectionPath, type GithubConnection } from "../../src/agent-github"
import { browser } from "./agent-switch"

export type Owner = Parameters<typeof browser>[1] & AgentRef
export const repository = "https://github.com/Example/Project.git"
export const path = githubConnectionPath
export const initial = { expectedRevision: "initial" }
export const token = "github_pat_" + "test".repeat(17)
export const second = "github_pat_" + "next".repeat(17)
export const target = "example/project"

export function fakeGithub() {
  const state = { calls: [] as string[], login: "fixture", resource: target, failure: 0, beforeReply: async () => {} }
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const request = new Request(url, init)
    const credential = request.headers.get("authorization")
    if (request.redirect !== "manual" && request.redirect !== "error") return new Response(null, { status: 400 })
    const key = credential === "Bearer " + token ? "first" : credential === "Bearer " + second ? "second" : "unknown"
    state.calls.push(key + " " + request.method + " " + request.url)
    await state.beforeReply()
    if (state.failure) return Response.json({ error: token }, { status: state.failure })
    const body = request.url === "https://api.github.com/user" ? { login: state.login }
      : { full_name: state.resource, permissions: { push: true }, private_url: token }
    return Response.json(body)
  })
  return state
}

export async function client(env: Env, owner: Owner) {
  const { read, call } = browser(env, owner)
  const view = await read()
  const saved = async () => {
    const response = await call(view, path)
    expect(response.headers.get("cache-control")).toContain("no-store")
    return response.json<GithubConnection>()
  }
  const connect = (expectedRevision = "initial", key = token) => call(view, path, { expectedRevision, token: key, repository }, "PUT")
  return { owner, call, view, saved, connect, check: (revision: string) => call(view, path, { expectedRevision: revision }),
    remove: (revision: string) => call(view, path, { expectedRevision: revision }, "DELETE") }
}
