import { expect, test } from "bun:test"
import {
  activationArtifactPaths, activationNames, digestText, fixtureDropIn, installReceiptFindings,
  parseProcStatus, parseSystemctlShow, parseUmask,
} from "../scripts/standalone-install/activation"
import {
  cleanupActivation, fileKind, initialAccountState, inspectStatePrivacy, killMainProcess,
  parsePathStat, privilegedStat, privilegedStatIfPresent, provisionAccount, removeAccount,
  type AccountOps, type ActivationArtifacts, type CommandResult, type CleanupNames,
} from "../scripts/standalone-install/activation-host"
import { serviceAccountPlan } from "../scripts/standalone-install/account"
import { fixtureEnvironment } from "../scripts/standalone-install/fixture"
import { guardedInvocation } from "../scripts/standalone-install/invoke"

test("the systemd activation names stay in root-owned unit paths and an owner installation root", () => {
  const names = activationNames(4321)
  expect(names).toEqual({
    name: "aboiteau-rehearsal-4321",
    unit: "aboiteau-rehearsal-4321.service",
    root: "/opt/aboiteau-rehearsal-4321",
    work: "/opt/aboiteau-rehearsal-4321-work",
    unitFile: "/etc/systemd/system/aboiteau-rehearsal-4321.service",
    dropInDir: "/etc/systemd/system/aboiteau-rehearsal-4321.service.d",
    dropInFile: "/etc/systemd/system/aboiteau-rehearsal-4321.service.d/10-fixture.conf",
    wantsLink: "/etc/systemd/system/multi-user.target.wants/aboiteau-rehearsal-4321.service",
  })
  for (const pid of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => activationNames(pid)).toThrow("Unsafe rehearsal PID")
  }
})

test("the activation preflight enumerates every PID-derived artifact it may create or remove", () => {
  const names = activationNames(4321)
  expect(activationArtifactPaths(names)).toEqual([
    names.root, names.work, names.unitFile, names.dropInDir, names.dropInFile, names.wantsLink,
  ])
})

test("guarded invocations either run directly or drop to the dedicated account with a clean environment", () => {
  const base = { guard: "/tmp/guard", binary: "/tmp/bundle/bin/aboiteau", args: ["install", "/opt/root", "/tmp/bundle"], cwd: "/tmp/cwd" }
  expect(guardedInvocation(base)).toEqual({
    program: "/tmp/guard",
    args: ["/tmp/bundle/bin/aboiteau", "install", "/opt/root", "/tmp/bundle"],
    env: { HOME: "/tmp/cwd", TMPDIR: "/tmp/cwd", BUN_INSTALL_CACHE_DIR: "/tmp/cwd", XDG_CACHE_HOME: "/tmp/cwd" },
  })
  expect(guardedInvocation({ ...base, runAs: "aboiteau" })).toEqual({
    program: "sudo",
    args: [
      "-n", "-u", "aboiteau", "--", "/usr/bin/env", "-i", "PATH=/usr/bin:/bin",
      "HOME=/tmp/cwd", "TMPDIR=/tmp/cwd", "BUN_INSTALL_CACHE_DIR=/tmp/cwd", "XDG_CACHE_HOME=/tmp/cwd",
      "/tmp/guard", "/tmp/bundle/bin/aboiteau", "install", "/opt/root", "/tmp/bundle",
    ],
    env: { PATH: "/usr/bin:/bin" },
  })
  expect(() => guardedInvocation({ ...base, runAs: "root" })).toThrow()
  expect(() => guardedInvocation({ ...base, runAs: "Bad User" })).toThrow()
})

test("the installed release receipt matches the packaged CLI shape and version", () => {
  expect(installReceiptFindings({ ok: true, changed: true, version: "0.1.0" }, "0.1.0")).toEqual([])
  expect(installReceiptFindings({ ok: true, changed: false, version: "0.1.0" }, "0.1.0")).toContain("Expected initial release change")
  expect(installReceiptFindings({ ok: true, changed: true }, "0.1.0")).toContain("Unexpected install receipt fields")
  expect(installReceiptFindings({ ok: true, changed: true, version: "0.1.1" }, "0.1.0")).toContain("Install version mismatch")
  expect(installReceiptFindings({ ok: false, changed: true, version: "0.1.0" }, "0.1.0")).toContain("Install did not succeed")
  expect(installReceiptFindings(null, "0.1.0")).toEqual(["Expected install receipt object"])
})

test("content digests are stable SHA-256 text digests for the rendered unit and drop-in", () => {
  expect(digestText("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
  expect(digestText(fixtureDropIn())).not.toBe(digestText("[Service]\n"))
})

test("the fixture drop-in opts the rendered unit into the rehearsal binding only", () => {
  expect(fixtureDropIn()).toBe("[Service]\nEnvironment=" + fixtureEnvironment + "=1\n")
  expect(fixtureDropIn().split("\n").filter(Boolean)).toEqual(["[Service]", "Environment=ABOITEAU_FIXTURE_BINDING=1"])
})

test("process status parsing reads the real uid, gid and umask of the service process", () => {
  const status = [
    "Name:\taboiteau", "Umask:\t0077", "Uid:\t1001\t1001\t1001\t1001", "Gid:\t1001\t1001\t1001\t1001",
  ].join("\n")
  expect(parseProcStatus(status)).toMatchObject({ Name: "aboiteau", Umask: "0077" })
  expect(parseUmask(status)).toBe(0o077)
  expect(parseUmask("Umask:\t0022")).toBe(0o022)
  expect(parseUmask("Umask:\tprivate")).toBeUndefined()
  expect(parseUmask("Name:\taboiteau")).toBeUndefined()
})

test("systemctl show properties keep values containing equals signs", () => {
  expect(parseSystemctlShow([
    "ActiveState=active", "SubState=running", "MainPID=123", "Environment=STATE_DIRECTORY=/opt/state FOO=1",
  ].join("\n"))).toEqual({
    ActiveState: "active", SubState: "running", MainPID: "123", Environment: "STATE_DIRECTORY=/opt/state FOO=1",
  })
})

function fakeRoot(handler: (args: string[]) => CommandResult) {
  const calls: string[][] = []
  const root = (args: string[]) => {
    calls.push(args)
    return handler(args)
  }
  return { calls, root }
}

function fakeOps(entries: Record<string, string>, handler: (args: string[]) => CommandResult = () => ({ status: 0, output: "" })) {
  const fake = fakeRoot(args => {
    if (args[0] === "userdel") {
      delete entries["passwd:" + args[1]]
      return { status: 0, output: "" }
    }
    if (args[0] === "groupdel") {
      delete entries["group:" + args[1]]
      return { status: 0, output: "" }
    }
    return handler(args)
  })
  const ops: AccountOps = {
    root: fake.root,
    entry(database, name) {
      const value = entries[database + ":" + name]
      return value === undefined ? { status: 2, output: "" } : { status: 0, output: value }
    },
  }
  return { calls: fake.calls, ops, entries }
}

const cleanupNames: CleanupNames = {
  unit: "aboiteau-rehearsal-1.service",
  root: "/opt/aboiteau-rehearsal-1",
  work: "/opt/aboiteau-rehearsal-1-work",
  unitFile: "/etc/systemd/system/aboiteau-rehearsal-1.service",
  dropInDir: "/etc/systemd/system/aboiteau-rehearsal-1.service.d",
  dropInFile: "/etc/systemd/system/aboiteau-rehearsal-1.service.d/10-fixture.conf",
  wantsLink: "/etc/systemd/system/multi-user.target.wants/aboiteau-rehearsal-1.service",
}

function cleanupArtifacts(account = initialAccountState()): ActivationArtifacts {
  return {
    root: true, work: true, unitFile: true, dropInDir: true, dropInFile: true,
    enableAttempted: true, reloaded: true, account,
  }
}

test("privileged inspection parses stat and tree output and never treats EACCES as missing", () => {
  const directory = parsePathStat("41c0 996 996 77")
  expect(directory).toEqual({ mode: 0o040700, uid: 996, gid: 996, inode: 77 })
  expect(fileKind(directory?.mode ?? 0)).toBe("directory")
  expect(fileKind(0o100600)).toBe("file")
  expect(fileKind(0o120777)).toBe("symlink")
  expect(parsePathStat("garbage")).toBeUndefined()

  const denied = fakeRoot(() => ({ status: 1, output: "stat: cannot statx '/opt/state/serve.lock': Permission denied" }))
  expect(() => privilegedStatIfPresent(denied.root, "/opt/state/serve.lock")).toThrow("inspect privileged path failed")
  expect(denied.calls).toEqual([["stat", "-c", "%f %u %g %i", "--", "/opt/state/serve.lock"]])
  expect(privilegedStatIfPresent(
    () => ({ status: 1, output: "stat: cannot statx '/opt/state/serve.lock': No such file or directory" }),
    "/opt/state/serve.lock",
  )).toBeUndefined()
  const missingSudo = fakeRoot(() => ({ status: 1, output: "sudo: a password is required" }))
  expect(() => privilegedStat(missingSudo.root, "/opt/state")).toThrow("inspect privileged path failed")
})

test("state privacy inspection runs as root and reports ownership, modes and symlinks", () => {
  const good = fakeRoot(() => ({
    status: 0,
    output: [
      "d 996 996 700 /opt/aboiteau-rehearsal-1/state",
      "f 996 996 600 /opt/aboiteau-rehearsal-1/state/workspace-tools.sqlite",
    ].join("\n"),
  }))
  expect(inspectStatePrivacy(good.root, "/opt/aboiteau-rehearsal-1/state", 996, 996)).toEqual([])
  expect(good.calls[0]?.slice(0, 3)).toEqual(["find", "-P", "/opt/aboiteau-rehearsal-1/state"])

  const bad = inspectStatePrivacy(() => ({
    status: 0,
    output: [
      "l 996 996 777 /opt/aboiteau-rehearsal-1/state/link",
      "f 0 0 644 /opt/aboiteau-rehearsal-1/state/workspace-tools.sqlite",
    ].join("\n"),
  }), "/opt/aboiteau-rehearsal-1/state", 996, 996)
  expect(bad).toEqual(expect.arrayContaining([
    "missing state root",
    "symbolic link: /opt/aboiteau-rehearsal-1/state/link",
    "ownership: /opt/aboiteau-rehearsal-1/state/workspace-tools.sqlite",
    "file mode: /opt/aboiteau-rehearsal-1/state/workspace-tools.sqlite",
  ]))
  expect(() => inspectStatePrivacy(() => ({ status: 1, output: "Permission denied" }), "/opt/state", 996, 996))
    .toThrow("inspect service state tree failed")
})

test("the rehearsal signals only the confirmed active unit main process through root", () => {
  const signal = fakeRoot(() => ({ status: 0, output: "" }))
  const active = { ActiveState: "active", SubState: "running", MainPID: "4321" }
  killMainProcess(signal.root, "aboiteau-rehearsal-1.service", 4321, active)
  expect(signal.calls).toEqual([["systemctl", "kill", "--kill-who=main", "-s", "KILL", "aboiteau-rehearsal-1.service"]])
  expect(() => killMainProcess(signal.root, "aboiteau-rehearsal-1.service", 4321, { ...active, MainPID: "9999" }))
    .toThrow("Refusing to signal")
  expect(() => killMainProcess(signal.root, "aboiteau-rehearsal-1.service", 4321, { ...active, SubState: "dead" }))
    .toThrow("Refusing to signal")
  expect(signal.calls).toHaveLength(1)
  expect(() => killMainProcess(() => ({ status: 1, output: "denied" }), "aboiteau-rehearsal-1.service", 4321, active))
    .toThrow("kill service main process failed")
})

test("partial account provisioning is reconciled and cleaned up, while pre-existing or unverified entries are preserved", () => {
  const plan = serviceAccountPlan()
  const entries: Record<string, string> = {}
  const state = initialAccountState()
  const ops = fakeOps(entries, args => {
    if (args[0] === "groupadd") {
      entries["group:aboiteau"] = "aboiteau:x:996:"
      return { status: 0, output: "" }
    }
    if (args[0] === "useradd") {
      entries["passwd:aboiteau"] = "aboiteau:x:996:996::/nonexistent:/usr/sbin/nologin"
      return { status: 6, output: "useradd: partial failure after creating entry" }
    }
    return { status: 0, output: "" }
  })
  expect(() => provisionAccount(plan, state, ops.ops)).toThrow("create service user failed")
  expect(state.attempted).toEqual({ user: true, group: true })
  const artifacts = cleanupArtifacts(state)
  artifacts.enableAttempted = false
  const errors = cleanupActivation(plan, cleanupNames, artifacts, ops.ops)
  expect(errors).toEqual([])
  expect(entries["passwd:aboiteau"]).toBeUndefined()
  expect(entries["group:aboiteau"]).toBeUndefined()
  expect(ops.calls.some(args => args[0] === "userdel")).toBe(true)
  expect(ops.calls.some(args => args[0] === "groupdel")).toBe(true)

  const preexisting = initialAccountState()
  preexisting.baseline = { user: true, group: true }
  preexisting.attempted = { user: true, group: true }
  const preserved = fakeOps({
    "group:aboiteau": "aboiteau:x:996:",
    "passwd:aboiteau": "aboiteau:x:996:996::/nonexistent:/usr/sbin/nologin",
  })
  expect(removeAccount(plan, preexisting, preserved.ops)).toEqual([])
  expect(preserved.calls.some(args => args[0] === "userdel")).toBe(false)
  expect(preserved.calls.some(args => args[0] === "groupdel")).toBe(false)

  const unverified = initialAccountState()
  unverified.attempted = { user: true, group: false }
  const mismatch = fakeOps({ "passwd:aboiteau": "aboiteau:x:0:0::/nonexistent:/usr/sbin/nologin" })
  expect(removeAccount(plan, unverified, mismatch.ops)).toContain("refusing to remove unverified service user entry")
  expect(mismatch.calls).toEqual([])
})

test("cleanup refuses destructive removal while the unit is not confirmed inactive and is idempotent once stopped", () => {
  const plan = serviceAccountPlan()
  const active = fakeOps({}, args => {
    if (args[0] === "systemctl" && args[1] === "stop") return { status: 1, output: "Failed to stop unit" }
    if (args[0] === "systemctl" && args[1] === "show") {
      return { status: 0, output: "ActiveState=active\nSubState=running\nMainPID=123\n" }
    }
    return { status: 0, output: "" }
  })
  const activeState = initialAccountState()
  activeState.attempted = { user: true, group: true }
  const activeErrors = cleanupActivation(plan, cleanupNames, cleanupArtifacts(activeState), active.ops)
  expect(activeErrors).toEqual(expect.arrayContaining([expect.stringContaining("refusing destructive cleanup")]))
  expect(active.calls.some(args => args.includes(cleanupNames.root))).toBe(false)
  expect(active.calls.some(args => args[0] === "userdel" || args[0] === "groupdel")).toBe(false)

  const entries: Record<string, string> = {
    "group:aboiteau": "aboiteau:x:996:",
    "passwd:aboiteau": "aboiteau:x:996:996::/nonexistent:/usr/sbin/nologin",
  }
  const stopped = fakeOps(entries, args => {
    if (args[0] === "systemctl" && args[1] === "show") {
      return { status: 0, output: "ActiveState=inactive\nSubState=dead\nMainPID=0\n" }
    }
    return { status: 0, output: "" }
  })
  const stoppedState = initialAccountState()
  stoppedState.attempted = { user: true, group: true }
  const artifacts = cleanupArtifacts(stoppedState)
  expect(cleanupActivation(plan, cleanupNames, artifacts, stopped.ops)).toEqual([])
  expect(cleanupActivation(plan, cleanupNames, artifacts, stopped.ops)).toEqual([])
  expect(stopped.calls.filter(args => args[0] === "userdel")).toHaveLength(1)
  expect(stopped.calls.filter(args => args[0] === "groupdel")).toHaveLength(1)
})
