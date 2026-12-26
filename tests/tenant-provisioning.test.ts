import { expect, test } from "bun:test"
import { AgentKey, provisionLayout, provisioning, ProvisionStep, TenantName } from "../src/blood/api-tenant-provisioning"

test("provisioning ABI selects the legacy key, suffix and display-name fallback", () => {
  const layout = provisionLayout()
  expect(layout.legacy).toBe("default")
  expect(layout.suffix).toBe("-default")
  expect(layout.limit).toBe(200)
  expect(layout.fallback).toBe("Workspace")
  expect(provisioning.id(true, true, true)).toBe(AgentKey.Legacy)
  expect(provisioning.id(true, false, true)).toBe(AgentKey.Suffixed)
  expect(provisioning.id(true, false, false)).toBe(AgentKey.Invalid)
  expect(provisioning.name(true, false)).toBe(TenantName.Use)
  expect(provisioning.name(false, false)).toBe(TenantName.Local)
  expect(provisioning.name(false, true)).toBe(TenantName.Fallback)
})

test("concurrent repair winners and losers both read back the authoritative agent", () => {
  expect(provisioning.hasDatabase(undefined)).toBe(false)
  expect(provisioning.hasUser({ email: "" })).toBe(false)
  expect(provisioning.hasTenant(null)).toBe(false)
  expect(provisioning.hasAgent(ProvisionStep.LookupAgent, null)).toBe(false)
  for (const changes of [0, 1]) {
    const step = provisioning.next(ProvisionStep.InsertAgent, provisioning.created(changes))
    expect(step).toBe(ProvisionStep.ReadBack)
    expect(provisioning.hasAgent(ProvisionStep.ReadBack, "winner")).toBe(true)
    expect(provisioning.next(step, false)).toBe(ProvisionStep.NoAgent)
  }
})
