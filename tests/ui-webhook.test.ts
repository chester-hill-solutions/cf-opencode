import { expect, test } from "bun:test"
import { hookFields, hookProblem, hookURL } from "../web/settings/webhook-data"

test("accepts exact event names and up to eight distinct scalar field names", () => {
  const values = hookFields(true, "release.created", " version, note_name , tag-id ")
  expect(values).toEqual({ enabled: true, event: "release.created", fields: ["version", "note_name", "tag-id"] })
  expect(hookProblem(values)).toBeUndefined()
  expect(hookProblem(hookFields(false, "repo:push", ""))).toBeUndefined()
  for (const event of ["", "a".repeat(65), "name.*", "staging test"]) {
    expect(hookProblem({ ...values, event })).toBeTruthy()
  }
  for (const name of ["event", "Authorization", "cookie", "apiKEY", "Token", "secret", "password", "__proto__", "prototype",
    "constructor", "a".repeat(49), "one,two,one", "nested.name", "a,b,c,d,e,f,g,h,i"]) {
    expect(hookProblem(hookFields(true, "push", name))).toBeTruthy()
  }
})

test("only displays webhook delivery URLs scoped to the current deployment", () => {
  const origin = "https://example.invalid"
  const path = "/api/automations/webhooks/f00d"
  expect(hookURL(path, origin)).toBe(origin + path)
  for (const input of ["//elsewhere.invalid", "/api/internal", path + "/..", path + "?key=value", path + "#hash"]) {
    expect(() => hookURL(input, origin)).toThrow()
  }
})
