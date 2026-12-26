import { describe, expect, test } from "bun:test"
import { CfCliR2Probe, extractR2Keys } from "./deployed-probes"

describe("deployed cf R2 probe", () => {
  test("extracts keys from direct and wrapped cf r2 list shapes", () => {
    expect(extractR2Keys([{ key: "workspaces/a/one.tar.gz" }])).toEqual(["workspaces/a/one.tar.gz"])
    expect(extractR2Keys({ result: [{ key: "tenants/t/agents/a/account/state.tar.gz" }] })).toEqual([
      "tenants/t/agents/a/account/state.tar.gz",
    ])
    expect(extractR2Keys({ result: { objects: [{ key: "workspaces/b/two.tar.gz" }] } })).toEqual([
      "workspaces/b/two.tar.gz",
    ])
    expect(extractR2Keys({ result: [] })).toEqual([])
  })

  test("lists prefix keys and reads text without mutating objects", async () => {
    const calls: string[][] = []
    const probe = new CfCliR2Probe("run-bucket", async args => {
      calls.push(args)
      if (args[2] === "list") return JSON.stringify([{ key: "workspaces/conv/a.tar.gz" }])
      return "enc:payload"
    })
    expect(await probe.list("workspaces/conv/")).toEqual(["workspaces/conv/a.tar.gz"])
    expect(await probe.getText("workspaces/conv/a.tar.gz")).toBe("enc:payload")
    expect(calls).toEqual([
      ["r2", "objects", "list", "--bucket-name", "run-bucket", "--prefix", "workspaces/conv/"],
      ["r2", "objects", "get", "workspaces/conv/a.tar.gz", "--bucket-name", "run-bucket", "--text"],
    ])
  })

  test("getText returns null when the object cannot be read", async () => {
    const probe = new CfCliR2Probe("run-bucket", async () => {
      throw new Error("not_found")
    })
    expect(await probe.getText("missing")).toBeNull()
  })
})
