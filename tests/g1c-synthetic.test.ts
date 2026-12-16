import { describe, expect, test } from "bun:test"
import {
  G1C_SYNTHETIC_PROVIDER_ENV, G1C_SYNTHETIC_PROVIDER_MODE,
  g1cSyntheticContainerEnvironment, g1cSyntheticProviderEnabled,
} from "../src/g1c-synthetic"

describe("G1-C synthetic provider env gate", () => {
  test("forwards and enables only the exact staging mode", () => {
    expect(g1cSyntheticContainerEnvironment({ G1_SYNTHETIC_PROVIDER: G1C_SYNTHETIC_PROVIDER_MODE }))
      .toEqual({ [G1C_SYNTHETIC_PROVIDER_ENV]: G1C_SYNTHETIC_PROVIDER_MODE })
    expect(g1cSyntheticProviderEnabled({ G1_SYNTHETIC_PROVIDER: "g1c-v1" })).toBe(true)
    expect(g1cSyntheticContainerEnvironment({ G1_SYNTHETIC_PROVIDER: "off" })).toEqual({})
    expect(g1cSyntheticContainerEnvironment({})).toEqual({})
    expect(g1cSyntheticProviderEnabled({})).toBe(false)
    expect(g1cSyntheticProviderEnabled({ G1_SYNTHETIC_PROVIDER: "g1c-v1 " })).toBe(false)
  })
})
