import { expect, it } from "bun:test"
import {
  qualificationAction,
  WORK_REPLY_QUALIFICATION_KEY,
  WORK_REPLY_QUALIFICATION_ORIGIN,
} from "../scripts/work-reply-qualification/route"

const fixtureToken = "f".repeat(40)
const apiToken = "a".repeat(40)

function request(path: string, options: { method?: string; origin?: string; authorization?: string } = {}) {
  const headers = new Headers()
  if (options.authorization !== undefined) headers.set("authorization", options.authorization)
  return new Request(`${options.origin ?? WORK_REPLY_QUALIFICATION_ORIGIN}${path}`, {
    method: options.method ?? "POST",
    headers,
  })
}

it("exports the dedicated staging route identity", () => {
  expect(WORK_REPLY_QUALIFICATION_ORIGIN).toBe("https://aboiteau-work-reply-qualification.chester-hill-solutions.workers.dev")
  expect(WORK_REPLY_QUALIFICATION_KEY).toBe("work-reply-qualification")
})

it("allows only the three qualification actions with the dedicated fixture token", () => {
  for (const action of ["inspect", "restart", "expire"] as const) {
    expect(qualificationAction(request(`/qualification/work-reply/${action}`, {
      authorization: `Bearer ${fixtureToken}`,
    }), fixtureToken, apiToken)).toBe(action)
  }
})

it("requires the exact HTTPS origin, path, method, and a query-free URL", () => {
  const authorization = `Bearer ${fixtureToken}`
  const invalidRequests = [
    request("/qualification/work-reply/inspect", { origin: WORK_REPLY_QUALIFICATION_ORIGIN.replace("https:", "http:"), authorization }),
    request("/qualification/work-reply/inspect", { origin: "https://example.com", authorization }),
    request("/qualification/work-reply/inspect/", { authorization }),
    request("/qualification/work-reply/unknown", { authorization }),
    request("/qualification/work-reply/expire", { method: "GET", authorization }),
    request("/qualification/work-reply/restart?force=true", { authorization }),
  ]
  for (const req of invalidRequests) expect(qualificationAction(req, fixtureToken, apiToken)).toBeUndefined()
})

it("requires a Bearer fixture token of at least 32 characters", () => {
  const url = "/qualification/work-reply/inspect"
  const shortToken = "f".repeat(31)
  for (const authorization of [
    undefined,
    fixtureToken,
    `Basic ${fixtureToken}`,
    `Bearer ${shortToken}`,
  ]) {
    expect(qualificationAction(request(url, { authorization }), fixtureToken, apiToken)).toBeUndefined()
  }
  expect(qualificationAction(request(url, { authorization: `Bearer ${shortToken}` }), shortToken, apiToken)).toBeUndefined()
})

it("refuses absent API credentials and refuses reuse of the API token as the fixture token", () => {
  const req = request("/qualification/work-reply/restart", { authorization: `Bearer ${fixtureToken}` })
  expect(qualificationAction(req, fixtureToken, undefined)).toBeUndefined()
  expect(qualificationAction(request("/qualification/work-reply/restart", {
    authorization: `Bearer ${apiToken}`,
  }), apiToken, apiToken)).toBeUndefined()
})
