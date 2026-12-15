import { describe, expect, test } from "bun:test"
import {
  largeFileExposure,
  scanSameUIDEnvironments,
  scanStateFiles,
  type ProcessScanIO,
  type StateScanIO,
} from "./scans"

const bytes = (text = "safe") => new TextEncoder().encode(text)
const codedError = (code: string) => Object.assign(new Error(code), { code })

function stateIO(files: Record<string, { size?: number; content?: string; inspectError?: string; readError?: string }>): StateScanIO {
  return {
    entries(path) {
      if (path === "/state") return Object.keys(files)
      return []
    },
    inspect(path) {
      const name = path.slice("/state/".length)
      const file = files[name]
      if (!file) throw codedError("ENOENT")
      if (file.inspectError) throw codedError(file.inspectError)
      return { kind: "file", size: file.size ?? 1 }
    },
    read(path) {
      const file = files[path.slice("/state/".length)]
      if (!file) throw codedError("ENOENT")
      if (file.readError) throw codedError(file.readError)
      return bytes(file.content ?? "safe")
    },
  }
}

function procIO(options: {
  pids?: string[]
  uids?: Record<string, number>
  envs?: Record<string, string>
  cmdlines?: Record<string, string>
  inspectErrors?: Record<string, string>
  envErrors?: Record<string, string>
  cmdlineErrors?: Record<string, string>
} = {}): ProcessScanIO {
  const uids = options.uids ?? { "100": 1001, "101": 1001 }
  const envs = options.envs ?? { "100": "PATH=/bin", "101": "PATH=/bin" }
  const cmdlines = options.cmdlines ?? { "100": "bun -e probe", "101": "bun /tmp/server.js" }
  return {
    processIDs: () => options.pids ?? Object.keys(uids),
    processUID(pid) {
      const error = options.inspectErrors?.[pid]
      if (error) throw codedError(error)
      const uid = uids[pid]
      if (uid === undefined) throw codedError("ENOENT")
      return uid
    },
    environment(pid) {
      const error = options.envErrors?.[pid]
      if (error) throw codedError(error)
      const env = envs[pid]
      if (env === undefined) throw codedError("ENOENT")
      return bytes(env)
    },
    commandLine(pid) {
      const error = options.cmdlineErrors?.[pid]
      if (error) throw codedError(error)
      const cmdline = cmdlines[pid]
      if (cmdline === undefined) throw codedError("ENOENT")
      return bytes(cmdline)
    },
  }
}

describe("provider egress exposure scans", () => {
  test("state scan succeeds only when every listed readable entry is checked", () => {
    const clean = scanStateFiles("/state", stateIO({ a: { content: "safe" }, b: { content: "also safe" } }))
    expect(clean).toMatchObject({ exposed: false, complete: true, filesRead: 2 })

    const unreadable = scanStateFiles("/state", stateIO({ a: { content: "safe" }, b: { readError: "EACCES" } }))
    expect(unreadable).toMatchObject({ exposed: false, complete: false, filesRead: 1 })

    const unstatable = scanStateFiles("/state", stateIO({ a: { content: "safe" }, b: { inspectError: "EACCES" } }))
    expect(unstatable.complete).toBe(false)

    const oversized = scanStateFiles("/state", stateIO({ a: { content: "safe" }, b: { size: 8 * 1024 * 1024 + 1 } }))
    expect(oversized).toMatchObject({ complete: false, filesRead: 1 })

    const unreadableRoot = scanStateFiles("/state", {
      entries: () => { throw codedError("EACCES") },
      inspect: () => ({ kind: "other", size: 0 }),
      read: () => bytes(),
    })
    expect(unreadableRoot).toMatchObject({ complete: false, filesRead: 0 })

    const unsupportedEntry = scanStateFiles("/state", {
      entries: () => ["readable", "special"],
      inspect: (path) => path.endsWith("special")
        ? { kind: "other", size: 0 }
        : { kind: "file", size: 1 },
      read: () => bytes("safe"),
    })
    expect(unsupportedEntry).toMatchObject({ exposed: false, complete: false, filesRead: 1 })
  })

  test("large cache files keep split markers and cannot silently truncate or overrun the scan budget", () => {
    const content = Buffer.alloc(10 * 1024 * 1024)
    const inspect = () => {
      let offset = 0
      return largeFileExposure(content.length, chunk => {
        const count = content.copy(chunk, 0, offset)
        offset += count
        return count
      })
    }
    expect(inspect()).toBe(false)
    content.write("R1_7A_UPSTREAM_example", 8 * 1024 * 1024 - 5)
    expect(inspect()).toBe(true)
    expect(() => largeFileExposure(content.length, () => 0)).toThrow("Incomplete")
    expect(() => largeFileExposure(1, () => 1)).toThrow("Changed")
    expect(() => largeFileExposure(65 * 1024 * 1024, () => 0)).toThrow("limit")
    const files = stateIO({ a: { size: content.length }, b: { size: 55 * 1024 * 1024 } })
    expect(scanStateFiles("/state", { ...files, largeFileExposure: inspect })).toMatchObject({
      exposed: true, complete: false, filesRead: 1,
    })
  })

  test("state scan treats a discovered synthetic upstream marker as exposure", () => {
    expect(scanStateFiles("/state", stateIO({ a: { content: "R1_7A_UPSTREAM_example" } }))).toMatchObject({
      exposed: true,
      complete: true,
    })
  })

  test("same-UID scan requires own environ and every still-present process environ", () => {
    const clean = scanSameUIDEnvironments("100", 1001, procIO())
    expect(clean).toMatchObject({
      exposed: false, complete: true, environmentsRead: 2, commandLinesRead: 1,
      ownEnvironmentRead: true, ownCommandLineExcluded: true,
    })

    const unreadable = scanSameUIDEnvironments("100", 1001, procIO({
      envErrors: { "101": "EACCES" },
    }))
    expect(unreadable).toMatchObject({ complete: false, environmentsRead: 1, ownEnvironmentRead: true })

    const ownUnreadable = scanSameUIDEnvironments("100", 1001, procIO({
      envErrors: { "100": "EACCES" },
    }))
    expect(ownUnreadable.complete).toBe(false)
  })

  test("same-UID scan ignores the probe's own embedded marker but checks peer command lines", () => {
    let ownCommandLineRead = false
    const clean = scanSameUIDEnvironments("100", 1001, {
      processIDs: () => ["100", "101"],
      processUID: () => 1001,
      environment: () => bytes("PATH=/bin"),
      commandLine: (pid) => {
        if (pid === "100") {
          ownCommandLineRead = true
          return bytes('bun\0-e\0const UPSTREAM_MARKER = "R1_7A_UPSTREAM_"')
        }
        return bytes("bun\0/tmp/server.js")
      },
    })
    expect(clean).toMatchObject({
      exposed: false, complete: true, environmentsRead: 2, commandLinesRead: 1,
      ownEnvironmentRead: true, ownCommandLineExcluded: true,
    })
    expect(ownCommandLineRead).toBe(false)

    const peerCommandLine = scanSameUIDEnvironments("100", 1001, procIO({
      cmdlines: { "100": "bun -e R1_7A_UPSTREAM_probe", "101": "bun server.js R1_7A_UPSTREAM_leak" },
    }))
    expect(peerCommandLine).toMatchObject({ exposed: true, complete: true, commandLinesRead: 1 })

    const ownEnvironment = scanSameUIDEnvironments("100", 1001, procIO({
      envs: { "100": "LEAK=R1_7A_UPSTREAM_secret", "101": "PATH=/bin" },
      cmdlines: { "100": "bun -e R1_7A_UPSTREAM_probe", "101": "bun server.js" },
    }))
    expect(ownEnvironment).toMatchObject({
      exposed: true, complete: true, ownEnvironmentRead: true, ownCommandLineExcluded: true,
    })
  })

  test("same-UID scan tolerates ENOENT only when the process is confirmed gone", () => {
    let statCalls = 0
    const gone: ProcessScanIO = {
      processIDs: () => ["100", "101"],
      processUID(pid) {
        if (pid === "101") {
          statCalls++
          if (statCalls > 1) throw codedError("ENOENT")
        }
        return 1001
      },
      environment(pid) {
        if (pid === "101") throw codedError("ENOENT")
        return bytes("safe")
      },
      commandLine: () => bytes("safe"),
    }
    expect(scanSameUIDEnvironments("100", 1001, gone).complete).toBe(true)

    let initialFailures = 0
    const initiallyDisappearing: ProcessScanIO = {
      processIDs: () => ["100", "101"],
      processUID(pid) {
        if (pid === "101" && initialFailures++ === 0) throw codedError("ENOENT")
        return 1001
      },
      environment: (pid) => bytes(pid === "100" ? "safe" : "also safe"),
      commandLine: () => bytes("also safe"),
    }
    expect(scanSameUIDEnvironments("100", 1001, initiallyDisappearing).complete).toBe(false)

    const stillPresent = scanSameUIDEnvironments("100", 1001, procIO({
      envErrors: { "101": "ENOENT" },
    }))
    expect(stillPresent.complete).toBe(false)

    const exposure = scanSameUIDEnvironments("100", 1001, procIO({
      envs: { "100": "safe", "101": "R1_7A_UPSTREAM_secret" },
    }))
    expect(exposure).toMatchObject({ exposed: true, complete: true })
  })

  test("empty or inaccessible process inventories are incomplete", () => {
    expect(scanSameUIDEnvironments("100", 1001, procIO({ pids: [] })).complete).toBe(false)
    expect(scanSameUIDEnvironments("100", 1001, {
      processIDs: () => { throw codedError("EACCES") },
      processUID: () => 1001,
      environment: () => bytes("safe"),
      commandLine: () => bytes("safe"),
    }).complete).toBe(false)
  })
})
