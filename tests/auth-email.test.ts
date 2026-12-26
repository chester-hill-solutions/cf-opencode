import { expect, test } from "bun:test"
import { Claim, emailLayout, emailPolicy, Probe } from "../src/blood/api-auth-email"

test("email route plans rate limit before configuration and never rewrite verification", () => {
  const standard: ReturnType<typeof emailPolicy.route>["steps"] = ["configure", "sanitize", "forward"]
  for (const path of ["sign-up/email", "sign-in/email", "request-password-reset", "reset-password", "send-verification-email"]) {
    const url = `/api/auth/${path}`
    const post = emailPolicy.route("POST", url)
    expect(post.steps).toEqual(["limit", ...standard])
    expect(emailPolicy.pending(post.route, 200)).toBe(path === "sign-up/email")
    expect(emailPolicy.route("GET", url).steps).toEqual(standard)
    expect(emailPolicy.route("POST", url + "/").steps).toEqual(standard)
  }
  expect(emailPolicy.route("POST", "/api/auth/verify-email").steps).toEqual(["verify"])
  expect(emailLayout().session).toEqual(["provision", "bind"])
  expect(emailLayout().redirects).toEqual(["callbackURL", "redirectTo", "errorCallbackURL", "newUserCallbackURL"])
  expect(emailLayout().blocked).toEqual(["/api/auth", "/login"])
})

test("email verification refuses failed claims and retains ambiguous responses", () => {
  expect(emailPolicy.configuration(false)).toBe(0)
  expect(emailPolicy.configuration(true)).toBe(503)
  expect(emailPolicy.insert(true, false)).toBe(Claim.Unavailable)
  expect(emailPolicy.insert(false, false)).toBe(Claim.Spent)
  expect(emailPolicy.insert(false, true)).toBe(Claim.Forward)
  const redirect = emailPolicy.probe(false, 302, true, true)
  expect(redirect).toBe(Probe.Location)
  expect(emailPolicy.release(redirect)).toBe(false)
  expect(emailPolicy.release(redirect, true)).toBe(true)
  const json = emailPolicy.probe(false, 200, false, true)
  expect(json).toBe(Probe.Json)
  expect(emailPolicy.release(json)).toBe(false)
  expect(emailPolicy.release(json, false)).toBe(true)
  expect(emailPolicy.release(json, true)).toBe(false)
})
