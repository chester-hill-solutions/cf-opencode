import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkBloodAbi } from "../scripts/blood-abi"

const header = [0, 97, 115, 109, 1, 0, 0, 0]

test("Blood ABI rejects host imports before reading declarations", () => {
  // (import "a" "b" (memory 1))
  const bytes = Uint8Array.from([...header, 2, 8, 1, 1, 97, 1, 98, 2, 0, 1])
  expect(() => checkBloodAbi(bytes, "absent.ts")).toThrow("zero imports")
})

test("Blood ABI checks inherited overloads, argument types, results and export names", () => {
  // (func (export "f") (param i32) (result i32) local.get 0)
  const bytes = Uint8Array.from([
    ...header, 1, 6, 1, 96, 1, 127, 1, 127, 3, 2, 1, 0,
    7, 5, 1, 1, 102, 0, 0, 10, 6, 1, 4, 0, 32, 0, 11,
  ])
  const dir = mkdtempSync(join(tmpdir(), "blood-abi-"))
  const file = join(dir, "exports.ts")
  function check(method: string) {
    writeFileSync(file, `interface Parent { ${method} }\nexport interface BloodExports extends Parent {}`)
    checkBloodAbi(bytes, file)
  }
  try {
    check("f(x: 0 | 1): number")
    for (const method of ["f(x: number): number; f(): number", "f(x: bigint): number", "f(x: number): void"]) {
      expect(() => check(method)).toThrow("Blood ABI mismatch: f")
    }
    expect(() => check("g(): void")).toThrow("Missing Wasm export: g")
    expect(() => check("")).toThrow("Undeclared Wasm export: f")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
