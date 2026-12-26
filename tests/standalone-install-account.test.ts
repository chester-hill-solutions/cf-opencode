import { expect, test } from "bun:test"
import {
  accountFindings, parseGroupEntry, parsePasswdEntry, safeAccountName, serviceAccountPlan,
} from "../scripts/standalone-install/account"

const passwd = "aboiteau:x:996:996::/nonexistent:/usr/sbin/nologin\n"
const group = "aboiteau:x:996:\n"

test("the dedicated account plan creates a system non-login user and group and removes only those entries", () => {
  const plan = serviceAccountPlan()
  expect(plan).toEqual({
    user: "aboiteau",
    group: "aboiteau",
    createGroup: ["groupadd", "--system", "aboiteau"],
    createUser: [
      "useradd", "--system", "--gid", "aboiteau", "--no-create-home", "--home-dir", "/nonexistent",
      "--shell", "/usr/sbin/nologin", "aboiteau",
    ],
    removeUser: ["userdel", "aboiteau"],
    removeGroup: ["groupdel", "aboiteau"],
  })
  for (const [user, group] of [
    ["root", "aboiteau"], ["aboiteau", "root"], ["bad user", "aboiteau"], ["aboiteau", "bad group"],
    ["-aboiteau", "aboiteau"], ["aboiteau", "--help"],
  ]) {
    expect(() => serviceAccountPlan(user, group)).toThrow()
  }
  expect(safeAccountName("aboiteau")).toBe("aboiteau")
  expect(() => safeAccountName("../root", "service user")).toThrow("Unsafe service user")
})

test("passwd and group parsing keeps only valid decimal ids and rejects malformed entries", () => {
  expect(parsePasswdEntry(passwd)).toEqual({ name: "aboiteau", uid: 996, gid: 996, shell: "/usr/sbin/nologin" })
  expect(parseGroupEntry(group)).toEqual({ name: "aboiteau", gid: 996 })
  for (const text of ["", "aboiteau:x", "aboiteau:x:not-a-number:996::/nonexistent:/usr/sbin/nologin", "Bad:x:1:1::/:/bin/sh"]) {
    expect(parsePasswdEntry(text), text).toBeUndefined()
  }
  for (const text of ["", "aboiteau", "aboiteau:x:not-a-number:", "Bad:x:996:"]) {
    expect(parseGroupEntry(text), text).toBeUndefined()
  }
})

test("account findings accept only the dedicated non-login unprivileged identity", () => {
  expect(accountFindings(passwd, group, "aboiteau", "aboiteau")).toEqual([])
  expect(accountFindings("", group, "aboiteau", "aboiteau")).toContain("Missing or malformed service user")
  expect(accountFindings(passwd, "", "aboiteau", "aboiteau")).toContain("Missing or malformed service group")
  expect(accountFindings("aboiteau:x:0:0::/nonexistent:/usr/sbin/nologin\n", "aboiteau:x:0:\n", "aboiteau", "aboiteau"))
    .toEqual(expect.arrayContaining(["Service user must be unprivileged", "Service group must be unprivileged"]))
  expect(accountFindings("aboiteau:x:996:997::/nonexistent:/usr/sbin/nologin\n", group, "aboiteau", "aboiteau"))
    .toContain("Service user primary group mismatch")
  expect(accountFindings("aboiteau:x:996:996::/nonexistent:/bin/bash\n", group, "aboiteau", "aboiteau"))
    .toContain("Service user must be non-login")
  expect(accountFindings(passwd, group, "other", "aboiteau")).toContain("Unexpected service user")
})
