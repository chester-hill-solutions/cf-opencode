import { describe, expect, test } from "bun:test"
import {
  applyProbe,
  credentialGrants,
  effectiveAccess,
  publicCredential,
  validateCredentialInput,
  validateCredentialName,
  validatePolicy,
  validateProbeObservation,
} from "../src/workspace-credentials"

function makeCredential(name = "callcaster.live") {
  const result = validateCredentialInput(
    { name, service: "callcaster", baseUrl: "https://api.example.com/" },
    { existing: [], now: 10 },
  )
  if (!result.ok) throw new Error(result.error)
  return result.value
}

describe("credential names", () => {
  test("accepts scoped names and rejects invalid segments", () => {
    expect(validateCredentialName("callcaster.live")).toBe(true)
    expect(validateCredentialName("ngp.prod.readonly")).toBe(true)
    expect(validateCredentialName("Callcaster.live")).toBe(false)
    expect(validateCredentialName("callcaster..live")).toBe(false)
    expect(validateCredentialName("one.two.three.four")).toBe(false)
    expect(validateCredentialName(`${"a".repeat(33)}.live`)).toBe(false)
    expect(validateCredentialName(".callcaster")).toBe(false)
  })
})

describe("validateCredentialInput", () => {
  test("requires an HTTPS origin and normalizes a trailing slash", () => {
    for (const baseUrl of [
      "http://api.example.com",
      "https://user:pass@api.example.com",
      "https://@api.example.com",
      "https://api.example.com?token=x",
      "https://api.example.com#fragment",
    ]) {
      const result = validateCredentialInput(
        { name: "callcaster.live", service: "callcaster", baseUrl },
        { existing: [], now: 10 },
      )
      expect(result).toMatchObject({ ok: false, code: "INVALID_BASE_URL" })
    }

    expect(makeCredential().baseUrl).toBe("https://api.example.com")
  })

  test("derives the host by default and validates explicit host patterns", () => {
    expect(makeCredential().hosts).toEqual(["api.example.com"])
    const wildcard = validateCredentialInput(
      {
        name: "callcaster.live",
        service: "callcaster",
        baseUrl: "https://api.example.com",
        hosts: ["*.EXAMPLE.COM"],
      },
      { existing: [], now: 10 },
    )
    expect(wildcard.ok && wildcard.value.hosts).toEqual(["*.example.com"])

    for (const host of ["*", "example.com/path", "example.com:443"]) {
      const result = validateCredentialInput(
        {
          name: "callcaster.live",
          service: "callcaster",
          baseUrl: "https://api.example.com",
          hosts: [host],
        },
        { existing: [], now: 10 },
      )
      expect(result).toMatchObject({ ok: false, code: "INVALID_HOST" })
    }
  })

  test("defaults to bearer auth and validates header auth", () => {
    expect(makeCredential().auth).toEqual({ scheme: "bearer" })
    const header = validateCredentialInput(
      {
        name: "callcaster.live",
        service: "callcaster",
        baseUrl: "https://api.example.com",
        auth: { scheme: "header", name: "X-Api-Key" },
      },
      { existing: [], now: 10 },
    )
    expect(header.ok && header.value.auth).toEqual({ scheme: "header", name: "X-Api-Key" })

    for (const auth of [
      { scheme: "header", name: "bad name" },
      { scheme: "header" },
      { scheme: "basic" },
    ]) {
      const result = validateCredentialInput(
        { name: "callcaster.live", service: "callcaster", baseUrl: "https://api.example.com", auth },
        { existing: [], now: 10 },
      )
      expect(result).toMatchObject({ ok: false, code: "INVALID_AUTH" })
    }
  })

  test("rejects duplicate names and unknown fields", () => {
    const input = { name: "callcaster.live", service: "callcaster", baseUrl: "https://api.example.com" }
    expect(validateCredentialInput(input, { existing: ["callcaster.live"], now: 10 })).toMatchObject({
      ok: false,
      code: "CREDENTIAL_EXISTS",
    })
    expect(validateCredentialInput({ ...input, token: "secret" }, { existing: [], now: 10 })).toMatchObject({
      ok: false,
      code: "UNKNOWN_FIELD",
    })
  })
})

describe("validatePolicy", () => {
  const options = { agents: ["agent-a", "agent-b"], credentials: ["callcaster.live", "ngp.prod"] }

  test("rejects unknown agents, credentials, and duplicate grants", () => {
    expect(validatePolicy({ version: 1, agents: { other: { credentials: [] } } }, options)).toMatchObject({
      ok: false,
      code: "UNKNOWN_AGENT",
    })
    expect(
      validatePolicy({ version: 1, agents: { "agent-a": { credentials: ["missing"] } } }, options),
    ).toMatchObject({ ok: false, code: "UNKNOWN_CREDENTIAL" })
    expect(
      validatePolicy({ version: 1, agents: { "agent-a": { credentials: ["ngp.prod", "ngp.prod"] } } }, options),
    ).toMatchObject({ ok: false, code: "DUPLICATE_GRANT" })
  })

  test("sorts agent keys and credential arrays", () => {
    const result = validatePolicy(
      {
        version: 2,
        agents: {
          "agent-b": { credentials: ["ngp.prod", "callcaster.live"] },
          "agent-a": { credentials: ["ngp.prod"] },
        },
      },
      options,
    )
    expect(result).toEqual({
      ok: true,
      value: {
        version: 2,
        agents: {
          "agent-a": { credentials: ["ngp.prod"] },
          "agent-b": { credentials: ["callcaster.live", "ngp.prod"] },
        },
      },
    })
  })
})

describe("credential access views", () => {
  test("returns only public credentials and passes through delivery", () => {
    const credential = makeCredential()
    const policy = { version: 1, agents: { "agent-a": { credentials: [credential.name] } } }
    const access = effectiveAccess(policy, "agent-a", [credential], { delivery: "proxy" })
    expect(access).toEqual({
      agent: "agent-a",
      delivery: "proxy",
      credentials: [publicCredential(credential)],
    })
    expect(access.credentials[0]).not.toHaveProperty("hosts")
    expect(access.credentials[0]).not.toHaveProperty("createdAt")
    expect(effectiveAccess(policy, "missing", [credential], { delivery: "unavailable" })).toEqual({
      agent: "missing",
      delivery: "unavailable",
      credentials: [],
    })
  })

  test("lists credential grant holders in sorted order", () => {
    const policy = {
      version: 1,
      agents: {
        "agent-z": { credentials: ["callcaster.live"] },
        "agent-a": { credentials: ["callcaster.live"] },
        "agent-m": { credentials: [] },
      },
    }
    expect(credentialGrants(policy, "callcaster.live")).toEqual(["agent-a", "agent-z"])
  })
})

describe("probe observations", () => {
  test("enforces bounds and strips controls before accepting strings", () => {
    expect(validateProbeObservation({ notices: Array.from({ length: 17 }, () => "notice") })).toMatchObject({
      ok: false,
      code: "INVALID_OBSERVATION",
    })
    expect(validateProbeObservation({ capabilities: Array.from({ length: 33 }, () => "read") })).toMatchObject({
      ok: false,
      code: "INVALID_OBSERVATION",
    })
    expect(validateProbeObservation({ handle: "h".repeat(201) })).toMatchObject({
      ok: false,
      code: "INVALID_OBSERVATION",
    })
    expect(validateProbeObservation({ scope: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, "v"])) })).toMatchObject({
      ok: false,
      code: "INVALID_OBSERVATION",
    })
    expect(validateProbeObservation({ handle: "\u0001  service-user \n" })).toEqual({
      ok: true,
      value: { handle: "service-user" },
    })
  })

  test("applies observations, retains only the last sixteen notices, and bumps version", () => {
    const credential = makeCredential()
    credential.enrichment.notices = Array.from({ length: 15 }, (_, index) => ({
      text: `old-${index}`,
      source: "observed" as const,
      at: index,
    }))
    const observation = validateProbeObservation({
      handle: "operator",
      scope: { account: "live" },
      capabilities: ["read", "send"],
      notices: ["first", "second", "third"],
    })
    if (!observation.ok) throw new Error(observation.error)

    const updated = applyProbe(credential, observation.value, 50)
    expect(updated.enrichment.status).toBe("verified")
    expect(updated.enrichment.handle).toBe("operator")
    expect(updated.enrichment.scope).toEqual({ account: "live" })
    expect(updated.enrichment.capabilities).toEqual(["read", "send"])
    expect(updated.enrichment.notices).toHaveLength(16)
    expect(updated.enrichment.notices[0]).toEqual({ text: "old-2", source: "observed", at: 2 })
    expect(updated.enrichment.notices.slice(-3)).toEqual([
      { text: "first", source: "probe", at: 50 },
      { text: "second", source: "probe", at: 50 },
      { text: "third", source: "probe", at: 50 },
    ])
    expect(updated.enrichment.verifiedAt).toBe(50)
    expect(updated.updatedAt).toBe(50)
    expect(updated.version).toBe(2)
  })
})
