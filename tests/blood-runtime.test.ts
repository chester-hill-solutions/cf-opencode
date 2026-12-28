import { expect, test } from "bun:test"
import {
  BloodRefusalError, callOut, callText, isolatedJson, wasm,
  writeBytes, writeBytesPair, writePair, writeQuad, writeText, writeTriple,
} from "../src/blood/runtime"

const encoder = new TextEncoder()

function checkBytes(pointer: number, length: number, expected: Uint8Array<ArrayBuffer>) {
  expect(length).toBe(expected.length)
  expect(new Uint8Array(wasm.memory.buffer, pointer, length)).toEqual(expected)
}

test("text writes match UTF-8 across growth and shorter reuse", () => {
  for (const text of ["ASCII\0é中😀\ud800!\udfff", "界😀".repeat(4096), "", "a"]) {
    const { pointer, length } = writeText(text)
    checkBytes(pointer, length, encoder.encode(text))
  }
})

test("byte writes respect source offsets and refresh detached memory views", () => {
  const source = Uint8Array.of(99, 0, 255, 98).subarray(1, 3)
  const single = writeBytes(source)
  checkBytes(single.pointer, single.length, Uint8Array.of(0, 255))
  const prior = new Uint8Array(wasm.memory.buffer)
  wasm.memory.grow(1)
  expect(prior.byteLength).toBe(0)
  const pair = writeBytesPair(source, source.subarray(1))
  checkBytes(pair.firstPointer, pair.firstLength, Uint8Array.of(0, 255))
  checkBytes(pair.secondPointer, pair.secondLength, Uint8Array.of(255))
})

test("multi-field writes encode adjacent fields independently at byte offsets", () => {
  const first = "é\ud800"
  const last = "\udc00😀"
  const pair = writePair(first, last)
  expect(pair.secondPointer).toBe(pair.firstPointer + pair.firstLength)
  checkBytes(pair.firstPointer, pair.firstLength, encoder.encode(first))
  checkBytes(pair.secondPointer, pair.secondLength, encoder.encode(last))

  const middle = "界".repeat(32768)
  const triple = writeTriple("", middle, last)
  expect(triple.secondPointer).toBe(triple.firstPointer)
  expect(triple.thirdPointer).toBe(triple.secondPointer + triple.secondLength)
  checkBytes(triple.firstPointer, triple.firstLength, encoder.encode(""))
  checkBytes(triple.secondPointer, triple.secondLength, encoder.encode(middle))
  checkBytes(triple.thirdPointer, triple.thirdLength, encoder.encode(last))

  const quad = writeQuad(first, middle, last, middle)
  checkBytes(quad.firstPointer, quad.firstLength, encoder.encode(first))
  checkBytes(quad.secondPointer, quad.secondLength, encoder.encode(middle))
  checkBytes(quad.thirdPointer, quad.thirdLength, encoder.encode(last))
  checkBytes(quad.fourthPointer, quad.fourthLength, encoder.encode(middle))
})

test("output retries preserve input and read fresh memory after growth", () => {
  const text = "résumé😀"
  const bytes = encoder.encode(text)
  let previous = 0
  expect(callText((input, length, out, capacity) => {
    checkBytes(input, length, bytes)
    if (!previous) {
      previous = capacity
      return -1
    }
    expect(capacity).toBeGreaterThan(previous)
    wasm.memory.grow(1)
    new Uint8Array(wasm.memory.buffer, out, length).set(bytes)
    return length
  }, text)).toBe(text)
  expect(callOut(() => 0)).toBe("")
  expect(() => callOut(() => -3)).toThrow(new BloodRefusalError(-3))
})

test("shared calls reject lengths beyond the output allocation", () => {
  expect(() => void callOut((_, capacity) => capacity + 1)).toThrow(RangeError)
})

test("isolated calls reject lengths beyond the output allocation", () => {
  expect(() => isolatedJson(null, () => (_p, _n, _out, capacity) => capacity + 1)).toThrow(RangeError)
})

test("isolated JSON wipes grown memory after a successful retry", () => {
  let memory: WebAssembly.Memory | undefined
  let previous = 0
  const value = isolatedJson("é😀", local => {
    memory = local.memory
    return (input, length, out, capacity) => {
      if (!previous) {
        previous = capacity
        return -1
      }
      expect(capacity).toBeGreaterThan(previous)
      local.memory.grow(1)
      const bytes = new Uint8Array(local.memory.buffer)
      bytes[bytes.length - 1] = 1
      bytes.copyWithin(out, input, input + length)
      return length
    }
  })
  expect(value).toBe("é😀")
  expect(memory).toBeDefined()
  if (memory) expect(new Uint8Array(memory.buffer).some(Boolean)).toBe(false)
})

test("fixed alternating payloads stop growing Wasm memory after warmup", () => {
  const large = "é".repeat(512 * 1024)
  function cycle() {
    expect(writeText(large).length).toBe(1 << 20)
    expect(writePair("a", "🦀").secondLength).toBe(4)
  }
  cycle()
  const warm = wasm.memory.buffer.byteLength
  for (let i = 0; i < 32; i++) cycle()
  expect(wasm.memory.buffer.byteLength).toBe(warm)
})

test("the committed backend stays within its measured byte budget", () => {
  const artifact = Bun.file(new URL("../blood/backend/aboiteau_backend.wasm", import.meta.url))
  expect(artifact.size).toBeGreaterThan(0)
  expect(artifact.size).toBeLessThanOrEqual(19_677_118)
})
