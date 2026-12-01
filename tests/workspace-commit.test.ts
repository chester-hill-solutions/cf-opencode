import { describe, expect, test } from "bun:test"
import { parseCommitRequest } from "../src/workspace-commit"

const valid = { message: "Fix the campaign status write", paths: ["app/a.ts", "test/a.test.ts"] }

describe("commit request", () => {
  test("accepts a bounded request and collapses the message", () => {
    expect(parseCommitRequest({ ...valid, message: "  Fix\n the   write " })).toEqual({
      message: "Fix the write", paths: valid.paths,
    })
  })

  test("deduplicates paths without dropping order", () => {
    expect(parseCommitRequest({ ...valid, paths: ["app/a.ts", "app/a.ts", "test/a.test.ts"] })).toMatchObject({
      paths: ["app/a.ts", "test/a.test.ts"],
    })
  })

  test("refuses absolute, escaping, glob and option-shaped paths", () => {
    for (const path of ["/etc/passwd", "app/../../secret", "-rf", "app/*.ts", ":(glob)**", "app/\\x", ".git/config", "app/.env"]) {
      expect(typeof parseCommitRequest({ ...valid, paths: [path] })).toBe("string")
    }
  })

  test("refuses an empty or oversized message, too many paths, and unknown keys", () => {
    expect(typeof parseCommitRequest({ ...valid, message: "  " })).toBe("string")
    expect(typeof parseCommitRequest({ ...valid, message: "x".repeat(201) })).toBe("string")
    expect(typeof parseCommitRequest({ ...valid, paths: [] })).toBe("string")
    expect(typeof parseCommitRequest({ ...valid, paths: Array.from({ length: 51 }, (_, index) => `app/${index}.ts`) })).toBe("string")
    expect(typeof parseCommitRequest({ ...valid, amend: true })).toBe("string")
  })

  test("refuses a non-object body", () => {
    for (const value of [undefined, null, "x", [], 1]) expect(typeof parseCommitRequest(value)).toBe("string")
  })
})
