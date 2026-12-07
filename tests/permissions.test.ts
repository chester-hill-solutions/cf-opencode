import { describe, expect, test } from "bun:test"
import {
  buildPermissionRules,
  DENY_COMMANDS,
  type PermissionEffect,
  type PermissionRule,
} from "../src/permissions"
// The installed runtime ships plain JS without declarations; using its own
// whole-value glob keeps these tests honest instead of reimplementing it.
// @ts-expect-error -- runtime dist has no type declarations
import { match } from "../runtime/opencode/node_modules/@opencode/core/dist/util/wildcard.js"

/** Evaluate rules exactly like OpenCode: last matching rule wins. */
const verdict = (
  rules: PermissionRule[],
  action: string,
  resource: string,
): PermissionEffect | undefined => {
  let effect: PermissionEffect | undefined
  for (const rule of rules) {
    if (rule.action === action && match(resource, rule.resource)) effect = rule.effect
  }
  return effect
}

describe("buildPermissionRules", () => {
  test("allows workspace edits and web access", () => {
    const rules = buildPermissionRules({}, "/workspace")
    expect(rules).toContainEqual({ action: "edit", resource: "/workspace/**", effect: "allow" })
    expect(rules).toContainEqual({ action: "read", resource: "/workspace/**", effect: "allow" })
    expect(rules).toContainEqual({ action: "webfetch", resource: "*", effect: "allow" })
    expect(rules).toContainEqual({ action: "websearch", resource: "*", effect: "allow" })
  })

  test("uses the configured workspace", () => {
    const rules = buildPermissionRules({}, "/srv/repo")
    expect(rules).toContainEqual({ action: "edit", resource: "/srv/repo/**", effect: "allow" })
  })

  test("asks for arbitrary shell and puts denials last", () => {
    const rules = buildPermissionRules({
      allow: ["bun test *"],
      ask: ["git push *"],
      deny: ["sudo *"],
    })
    const askIndex = rules.findIndex((rule) => rule.action === "shell" && rule.resource === "*")
    const denyIndex = rules.findIndex((rule) => rule.action === "shell" && rule.resource === "sudo *")
    expect(askIndex).toBeGreaterThan(-1)
    expect(denyIndex).toBeGreaterThan(askIndex)
    expect(rules).toContainEqual({ action: "shell", resource: "bun test *", effect: "allow" })
    expect(rules).toContainEqual({ action: "shell", resource: "git push *", effect: "ask" })
  })

  test("denies reading secrets and the metadata endpoint", () => {
    const rules = buildPermissionRules()
    expect(rules.some((rule) => rule.effect === "deny" && rule.resource.includes(".ssh"))).toBe(true)
    expect(rules.some((rule) => rule.effect === "deny" && rule.resource.includes(".env"))).toBe(true)
    expect(rules.some((rule) => rule.effect === "deny" && rule.resource.includes("169.254.169.254"))).toBe(true)
  })

  test("every default deny command is represented when supplied", () => {
    const rules = buildPermissionRules({ deny: [...DENY_COMMANDS] })
    for (const command of DENY_COMMANDS) {
      expect(rules).toContainEqual({ action: "shell", resource: command, effect: "deny" })
    }
  })

  test("a settings save cannot remove the hard-coded denials", () => {
    const rules = buildPermissionRules({ deny: [] })
    for (const command of DENY_COMMANDS) {
      expect(rules).toContainEqual({ action: "shell", resource: command, effect: "deny" })
    }
  })

  test("denies every env variant, harness state and metadata access", () => {
    const rules = buildPermissionRules({}, "/workspace")
    const denies = rules.filter((rule) => rule.effect === "deny")
    for (const action of ["read", "edit"]) {
      expect(denies).toContainEqual({ action, resource: "**/.env*", effect: "deny" })
      expect(denies).toContainEqual({ action, resource: "/workspace/.state/**", effect: "deny" })
      expect(denies).toContainEqual({ action, resource: "/**/.state/**", effect: "deny" })
    }
    expect(denies).toContainEqual({
      action: "webfetch",
      resource: "*169.254.169.254*",
      effect: "deny",
    })
    expect(denies).toContainEqual({ action: "shell", resource: "*.state*", effect: "deny" })
  })

  test("denies the live state root that holds provider credentials", () => {
    const rules = buildPermissionRules({}, "/workspace", "/var/lib/aboiteau/state")
    const denies = rules.filter((rule) => rule.effect === "deny")
    for (const action of ["read", "edit"]) {
      expect(denies).toContainEqual({
        action,
        resource: "/var/lib/aboiteau/state/**",
        effect: "deny",
      })
    }
    for (const pattern of [
      "*/var/lib/aboiteau/state*",
      "*$HOME*",
      "*${HOME}*",
      "*$XDG_CONFIG_HOME*",
      "*${XDG_DATA_HOME}*",
      "*~*",
    ]) {
      expect(denies).toContainEqual({ action: "shell", resource: pattern, effect: "deny" })
    }
  })

  test("uses the configured state root instead of the legacy layout", () => {
    const rules = buildPermissionRules({}, "/workspace", "/srv/harness-state/")
    expect(rules).toContainEqual({
      action: "read",
      resource: "/srv/harness-state/**",
      effect: "deny",
    })
    expect(rules).toContainEqual({
      action: "shell",
      resource: "*/srv/harness-state*",
      effect: "deny",
    })
  })

  test("orders catch-all asks before the exceptions they baseline", () => {
    // OpenCode uses the last matching rule, so a catch-all placed after an
    // allow would make the allow unreachable (every safe shell command would
    // ask, and every workspace edit would ask).
    const rules = buildPermissionRules({ allow: ["cat *"] }, "/workspace")
    const shellAsk = rules.findIndex((rule) => rule.action === "shell" && rule.resource === "*")
    const shellAllow = rules.findIndex((rule) => rule.action === "shell" && rule.resource === "cat *")
    const editAsk = rules.findIndex((rule) => rule.action === "edit" && rule.resource === "/**")
    const editAllow = rules.findIndex((rule) => rule.action === "edit" && rule.resource === "/workspace/**")
    expect(shellAsk).toBeGreaterThan(-1)
    expect(shellAllow).toBeGreaterThan(shellAsk)
    expect(editAsk).toBeGreaterThan(-1)
    expect(editAllow).toBeGreaterThan(editAsk)
  })

  test("resolves sample commands to the intended effect under last-match-wins", () => {
    const rules = buildPermissionRules(
      { allow: ["cat *", "git status *", "bun test *"], ask: ["git push *"], deny: ["sudo *"] },
      "/workspace",
      "/var/lib/aboiteau/state",
    )
    expect(verdict(rules, "shell", "cat /workspace/foo.txt")).toBe("allow")
    expect(verdict(rules, "shell", "git status --short")).toBe("allow")
    expect(verdict(rules, "shell", "bun test tests")).toBe("allow")
    expect(verdict(rules, "shell", "git push origin main")).toBe("ask")
    expect(verdict(rules, "shell", "rm -rf /tmp/x")).toBe("deny")
    expect(verdict(rules, "shell", "sudo ls")).toBe("deny")
    expect(verdict(rules, "shell", "cat /var/lib/aboiteau/state/config/opencode.json")).toBe("deny")
    expect(verdict(rules, "edit", "/workspace/a.txt")).toBe("allow")
    expect(verdict(rules, "edit", "/etc/passwd")).toBe("ask")
    expect(verdict(rules, "read", "/workspace/a.txt")).toBe("allow")
    expect(verdict(rules, "read", "/etc/passwd")).toBe("ask")
    expect(verdict(rules, "read", "/var/lib/aboiteau/state/config/opencode.json")).toBe("deny")
    expect(verdict(rules, "webfetch", "https://example.com")).toBe("allow")
    expect(verdict(rules, "webfetch", "http://169.254.169.254/latest")).toBe("deny")
  })
})

describe("shell dotenv guardrail", () => {
  const rules = buildPermissionRules(
    {
      allow: ["cat *", "head *", "tail *", "rg *", "bun test *"],
      ask: ["git push *"],
      deny: ["sudo *"],
    },
    "/workspace",
    "/var/lib/aboiteau/state",
  )

  test("denies dotenv variants through allowlisted readers", () => {
    for (const command of [
      "cat .env",
      "cat .env.local",
      "head -n 5 .env.production",
      "tail .env",
      "rg marker .env",
      "rg marker pkg/.env",
    ]) {
      expect(verdict(rules, "shell", command)).toBe("deny")
    }
  })

  test("denies dotenv in a compound command", () => {
    expect(verdict(rules, "shell", "cat .env && echo leaked")).toBe("deny")
  })

  test("agrees with the read/edit dotenv denial", () => {
    expect(verdict(rules, "read", "/workspace/.env")).toBe("deny")
    expect(verdict(rules, "edit", "/workspace/pkg/.env.local")).toBe("deny")
  })

  test("keeps ordinary text files allowed", () => {
    for (const command of ["cat README.md", "head -n 5 file", "rg marker src"]) {
      expect(verdict(rules, "shell", command)).toBe("allow")
    }
  })

  test("keeps the other hard denials ahead of allows", () => {
    expect(verdict(rules, "shell", "cat /var/lib/aboiteau/state/config/opencode.json")).toBe("deny")
    expect(verdict(rules, "shell", "curl http://169.254.169.254/latest")).toBe("deny")
    expect(verdict(rules, "shell", "sudo ls")).toBe("deny")
    expect(verdict(rules, "shell", "rm -rf /tmp/x")).toBe("deny")
    expect(verdict(rules, "shell", "bun test tests")).toBe("allow")
  })

  test("a settings save cannot remove the dotenv denial", () => {
    const withoutSettings = buildPermissionRules({ allow: ["cat *"], deny: [] })
    expect(verdict(withoutSettings, "shell", "cat .env")).toBe("deny")
  })
})
