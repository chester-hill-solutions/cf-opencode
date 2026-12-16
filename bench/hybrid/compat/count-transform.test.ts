import { expect, spyOn, test } from "bun:test"
import childProcess from "node:child_process"
import { existsSync } from "node:fs"
import { runCountTransform } from "./count-transform"

test("one fixed Python launch across both transforms, recreation and publish replay", async () => {
  const spawn = spyOn(childProcess, "spawnSync")
  try {
    const { light, python, approval } = await runCountTransform()
    expect(light).toMatchObject({ processStarts: 0, count: 42 })
    expect(python).toMatchObject({ revisionID: light.revisionID, count: 42, processStarts: 1 })
    expect(spawn).toHaveBeenCalledTimes(1)
    const [command, args, options] = spawn.mock.calls[0]
    expect(command).toBe("python3")
    expect(args).toEqual(["-I", "-c", expect.any(String)])
    expect(existsSync(String(options?.cwd))).toBe(false)
    expect(approval.committed.parentRevision).toBe(light.revisionID)
    expect(approval.publications).toBe(1)
    expect(approval.replay).toEqual(approval.committed)
    expect(approval.writesAfterApproval).toBe(0)
  } finally {
    spawn.mockRestore()
  }
})

test("a launch failure rejects the receipt and disposes scratch without retry", async () => {
  const spawn = spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("launch refused") })
  try {
    await expect(runCountTransform()).rejects.toThrow("launch refused")
    expect(spawn).toHaveBeenCalledTimes(1)
    const cwd = spawn.mock.calls[0][2]?.cwd
    expect(cwd).toBeString()
    expect(existsSync(String(cwd))).toBe(false)
  } finally {
    spawn.mockRestore()
  }
})
