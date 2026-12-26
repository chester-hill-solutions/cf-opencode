import { describe, expect, test } from "bun:test"
import { d1QueryArgs } from "./run"

describe("deployed D1 CLI query encoding", () => {
  test("sends bound params as a JSON body so positions and types are preserved", () => {
    const args = d1QueryArgs("db-id", "SELECT ?1 AS a, ?2 AS b, ?3 AS c", [123, "hello", null])
    expect(args.slice(0, 4)).toEqual(["d1", "query", "db-id", "--body"])
    expect(JSON.parse(args[4] ?? "{}")).toEqual({
      sql: "SELECT ?1 AS a, ?2 AS b, ?3 AS c",
      params: [123, "hello", null],
    })
    expect(args).not.toContain("--params")
  })

  test("omits params when the statement has none", () => {
    const args = d1QueryArgs("db-id", "SELECT name FROM d1_migrations", [])
    expect(JSON.parse(args[4] ?? "{}")).toEqual({ sql: "SELECT name FROM d1_migrations" })
  })
})
