import { expect, test } from "bun:test"
import { byteLimit, checkFaults, digest, fixture, prepare, transform, wasm } from "./kernel"
import { interrupt, percentile } from "./run"

const frozen = {
  task: ["fb1e705423d3e96f9e1ca7bfd848e0b3b9291bd3525ec96630a4c9899b4028a6", "7ae15c2831b98bf1085c93adb9ab8665e63bb80d5f96172cdd15b61ad9a20d53"],
  day: ["e03996231a568d39b3ca41e7621618467f739f46388103dd38e22a08c47e8cb5", "4f2ec3715fd80327a51d633429cb8ee7b171a6a5f1f4a0c7f08e080ec0d391cc"],
}

for (const arm of ["js", "wasm"] as const) {
  test(`${arm}: exact frozen output, no stale tail or input mutation on reuse`, () => {
    const engine = prepare(arm)
    for (const workload of ["day", "task", "day"] as const) {
      const { input, expected } = fixture(workload)
      const { bytes } = transform(engine, workload, input)
      expect([digest(input), digest(bytes)]).toEqual(frozen[workload])
      expect(bytes).toEqual(expected)
      bytes.fill(0)
      expect(digest(input)).toBe(frozen[workload][0])
    }
  })

  test(`${arm}: frame limits, little endian carry and overflow refusal`, () => {
    const engine = prepare(arm)
    const batch = (input: Uint8Array) => transform(engine, "day", input).bytes
    expect(batch(Uint8Array.of(255, 0, 0, 0))).toEqual(Uint8Array.of(0, 1, 0, 0))
    expect(batch(new Uint8Array(byteLimit)).at(-4)).toBe(1)
    expect(() => batch(new Uint8Array())).toThrow("Invalid frame")
    expect(() => batch(new Uint8Array(3))).toThrow("Unaligned")
    expect(() => batch(new Uint8Array(4).fill(255))).toThrow("overflow")
    expect(() => transform(engine, "task", new TextEncoder().encode('{"count":-1}'))).toThrow("Invalid count")
  })

  test(`${arm}: deadline and early cancellation both reap the disposable child`, async () => {
    for (const cause of ["deadline", "cancel"] as const) {
      expect(await interrupt(arm, cause)).toMatchObject({ arm, cause, signal: "SIGKILL" })
    }
  }, 25000)
}

test("fixed module has no ambient imports; all owned fault probes reject", () => {
  expect(digest(wasm)).toBe("9fd04cd559ded092ab58bd37502a60c6591f8c3a48b04c7205247515c754c43c")
  expect(WebAssembly.Module.imports(new WebAssembly.Module(wasm))).toEqual([])
  expect(checkFaults()).toEqual(["import-denied", "unresolved-import", "growth-denied", "out-of-bounds-trap", "output-limit", "input-limit"])
})

test("withhold p95 below the protocol minimum and retain the nearest rank", () => {
  const values = Array.from({ length: 20 }, (_, i) => 20 - i)
  expect(percentile(values.slice(1), 95)).toBeNull()
  expect(percentile(values, 95)).toBe(19)
})
