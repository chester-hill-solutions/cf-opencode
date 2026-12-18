import { expect, test } from "bun:test"
import {
  activationArtifactPaths, activationNames, digestText, fixtureDropIn, installReceiptFindings,
  parseProcStatus, parseSystemctlShow, parseUmask,
} from "../scripts/standalone-install/activation"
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
