import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { executeRepositoryAction, invokeRepositoryAction, WorkspaceRepositoryHost, type RepositoryCloneEnvironment, type RepositoryGitRunner } from "../workspace-repository"
import { accountSeedContainsStow } from "../control-server"
import type { WorkspaceRepositoryBinding } from "../src/workspace-repository"

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "aboiteau-binding-"))
  const source = join(root, "source"), bare = join(root, "remote.git"), workspace = join(root, "workspace"), stateRoot = join(root, "state"), runDir = join(root, "run")
  for (const path of [source, workspace, stateRoot]) mkdirSync(path)
  mkdirSync(join(workspace, ".stow"))
  const command = (args: string[], cwd = source, cloneEnvironment?: RepositoryCloneEnvironment) => {
    const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 10_000,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0", GIT_ALLOW_PROTOCOL: "file:https", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", ...(cloneEnvironment ?? {}) },
    })
    if (result.exitCode !== 0) throw new Error("synthetic Git fixture command failed")
    return result.stdout.toString().trim()
  }
  command(["init", "-b", "main"])
  command(["config", "user.name", "Synthetic Fixture"])
  command(["config", "user.email", "fixture@example.invalid"])
  writeFileSync(join(source, "README.md"), "synthetic base\n")
  command(["add", "."]); command(["commit", "-m", "base"])
  const baseCommit = command(["rev-parse", "HEAD"])
  command(["clone", "--bare", source, bare])
  const pending: WorkspaceRepositoryBinding = { schemaVersion: 1, bindingID: randomUUID(), repository: "https://github.com/example/synthetic", baseBranch: "main", workingBranch: "aboiteau/task", status: "pending", baseCommit: null }
  let cloneCount = 0
  const run: RepositoryGitRunner = async (args, cwd, cloneEnvironment) => {
    const offset = args[0] === "-c" ? 2 : 0
    if (args[offset] === "clone") {
      cloneCount++
      expect(JSON.parse(readFileSync(join(runDir, "workspace-repository.json"), "utf8")).phase).toBe("intent")
      // This private fixture transport never appears in the production API.
      args = args.map(arg => arg === pending.repository ? bare : arg)
    }
    return command(args, cwd, cloneEnvironment)
  }
  const perform = (input: Parameters<typeof executeRepositoryAction>[0]) => executeRepositoryAction(input, run)
  const syncGit: RepositoryGitRunner = async (args, cwd) => command(args.map(arg => arg === pending.repository ? bare : arg), cwd)
  const host = () => new WorkspaceRepositoryHost({ workspace, stateRoot, runDir, perform, syncGit })
  return { root, source, workspace, stateRoot, runDir, pending, baseCommit, command, run, perform, host, bare, clones: () => cloneCount, close: () => {
    const path = join(runDir, "workspace-repository.json")
    if (existsSync(path)) {
      const intent = JSON.parse(readFileSync(path, "utf8"))
      if (typeof intent.staging === "string" && /^\/tmp\/aboiteau-bound-[0-9a-f-]{36}$/.test(intent.staging)) rmSync(intent.staging, { recursive: true, force: true })
    }
    rmSync(root, { recursive: true, force: true })
  } }
}

describe("trusted workspace repository materialization", () => {
  test("sync fast-forwards the pinned remote while retaining metadata and ignored local files", async () => {
    const f = fixture()
    try {
      const host = f.host(); host.configure(f.pending); const binding = await host.prepare()
      const ignored = join(f.workspace, "generated.txt")
      mkdirSync(join(f.workspace, ".git", "info"), { recursive: true })
      writeFileSync(join(f.workspace, ".git", "info", "exclude"), "generated.txt\n")
      writeFileSync(ignored, "generated locally\n")
      writeFileSync(join(f.workspace, ".stow", "keep"), "platform metadata\n")
      writeFileSync(join(f.source, "README.md"), "independent edit\n")
      f.command(["add", "README.md"]); f.command(["commit", "-m", "remote edit"])
      const target = f.command(["rev-parse", "HEAD"])
      f.command(["push", f.bare, "HEAD:refs/heads/aboiteau/task"])
      expect(await host.syncBranch(binding, { expected: f.baseCommit, target })).toBe("synced")
      expect(f.command(["rev-parse", "HEAD"], f.workspace)).toBe(target)
      expect(readFileSync(ignored, "utf8")).toBe("generated locally\n")
      expect(readFileSync(join(f.workspace, ".stow", "keep"), "utf8")).toBe("platform metadata\n")
      expect(host.boundReceipt(binding).baseCommit).toBe(f.baseCommit)
      writeFileSync(join(f.source, "generated.txt"), "added remotely\n")
      f.command(["add", "generated.txt"]); f.command(["commit", "-m", "remote filename collision"])
      const collision = f.command(["rev-parse", "HEAD"])
      f.command(["push", f.bare, "HEAD:refs/heads/aboiteau/task"])
      await expect(host.syncBranch(binding, { expected: target, target: collision })).rejects.toThrow()
      expect(f.command(["rev-parse", "HEAD"], f.workspace)).toBe(target)
      expect(readFileSync(ignored, "utf8")).toBe("generated locally\n")
    } finally { f.close() }
  })

  test("sync preserves work across dirty, stale, divergent and local-ahead checkouts", async () => {
    const f = fixture()
    try {
      const host = f.host(); host.configure(f.pending); const binding = await host.prepare()
      writeFileSync(join(f.source, "README.md"), "remote edit\n")
      f.command(["add", "README.md"]); f.command(["commit", "-m", "remote edit"])
      const target = f.command(["rev-parse", "HEAD"])
      f.command(["push", f.bare, "HEAD:refs/heads/aboiteau/task"])
      const untracked = join(f.workspace, "scratch")
      writeFileSync(untracked, "uncommitted\n")
      expect(await host.syncBranch(binding, { expected: f.baseCommit, target })).toBe("dirty")
      expect(readFileSync(untracked, "utf8")).toBe("uncommitted\n")
      f.command(["add", "scratch"], f.workspace)
      f.command(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "local edit"], f.workspace)
      const local = f.command(["rev-parse", "HEAD"], f.workspace)
      expect(await host.syncBranch(binding, { expected: f.baseCommit, target })).toBe("changed")
      expect(await host.syncBranch(binding, { expected: local, target })).toBe("diverged")
      expect(await host.syncBranch(binding, { expected: local, target: f.baseCommit })).toBe("changed")
      f.command(["push", "--force", f.bare, `${f.baseCommit}:refs/heads/aboiteau/task`])
      expect(await host.syncBranch(binding, { expected: local, target: f.baseCommit })).toBe("local-ahead")
      expect(f.command(["rev-parse", "HEAD"], f.workspace)).toBe(local)
    } finally { f.close() }
  })
  test("protected bound receipt reads perform no Git/writes and reject missing, mismatched or unsafe authority", async () => {
    const f = fixture()
    try {
      let calls = 0
      const reader = new WorkspaceRepositoryHost({ workspace: f.workspace, stateRoot: f.stateRoot, runDir: f.runDir, perform: async () => { calls++; throw new Error("protected receipt must not execute") } })
      const expected = { ...f.pending, status: "bound" as const, baseCommit: f.baseCommit }
      expect(() => reader.boundReceipt(expected)).toThrow()
      expect(existsSync(f.runDir)).toBe(false)
      const host = f.host(); host.configure(f.pending); const receipt = await host.prepare()
      const path = join(f.runDir, "workspace-repository.json"), before = statSync(path).mtimeMs
      const mirror = readFileSync(join(f.stateRoot, "workspace-repository.json"), "utf8")
      expect(reader.boundReceipt(receipt)).toEqual(receipt)
      expect(calls).toBe(0)
      expect(statSync(path).mtimeMs).toBe(before)
      expect(readFileSync(join(f.stateRoot, "workspace-repository.json"), "utf8")).toBe(mirror)
      expect(() => reader.boundReceipt({ ...receipt, bindingID: randomUUID() })).toThrow()
      expect(() => reader.boundReceipt({ ...receipt, baseCommit: "0".repeat(40) })).toThrow()
      const intent = JSON.parse(readFileSync(path, "utf8"))
      writeFileSync(path, JSON.stringify({ ...intent, phase: "copying" }))
      expect(() => reader.boundReceipt(receipt)).toThrow()
      writeFileSync(path, JSON.stringify(intent)); chmodSync(path, 0o644)
      expect(() => reader.boundReceipt(receipt)).toThrow()
      expect(calls).toBe(0)
    } finally { f.close() }
  })

  test("clones an explicitly selected branch, records intent before effects and preserves base across retries/commits", async () => {
    const f = fixture()
    try {
      const host = f.host(); host.configure(f.pending)
      const receipt = await host.prepare()
      expect(receipt).toEqual({ ...f.pending, status: "bound", baseCommit: f.baseCommit })
      expect(f.command(["symbolic-ref", "--short", "HEAD"], f.workspace)).toBe(f.pending.workingBranch)
      expect(f.command(["config", "--get", "remote.origin.url"], f.workspace)).toBe(f.pending.repository)
      expect(await invokeRepositoryAction({ action: "verify", workspace: f.workspace, staging: `/tmp/aboiteau-bound-${randomUUID()}`, binding: receipt }, args => args)).toEqual({})
      f.command(["config", "user.name", "Fixture"], f.workspace); f.command(["config", "user.email", "fixture@example.invalid"], f.workspace)
      writeFileSync(join(f.workspace, "work.txt"), "working commit\n")
      f.command(["add", "work.txt"], f.workspace); f.command(["commit", "-m", "work"], f.workspace)
      const retry = f.host(); retry.configure(f.pending) // acknowledged start response was lost
      expect(await retry.prepare()).toEqual(receipt)
      expect((await f.host().prepare()).baseCommit).toBe(f.baseCommit) // process restart, no configure
      expect(f.command(["rev-parse", "HEAD"], f.workspace)).not.toBe(f.baseCommit)
      expect(f.clones()).toBe(1)
    } finally { f.close() }
  })

  test("uses a shared pinned commit after the branch advances and verifies it after cold adoption", async () => {
    const f = fixture()
    try {
      writeFileSync(join(f.source, "new.txt"), "after the run started")
      f.command(["add", "new.txt"])
      f.command(["commit", "-m", "new tip"])
      f.command(["push", f.bare, "main"])
      const host = f.host()
      host.configure({ ...f.pending, expectedBaseCommit: f.baseCommit })
      const receipt = await host.prepare()
      expect(receipt.baseCommit).toBe(f.baseCommit)
      expect(f.command(["rev-parse", "HEAD"], f.workspace)).toBe(f.baseCommit)
      expect(f.command(["rev-parse", "origin/main"], f.workspace)).not.toBe(f.baseCommit)
      expect(existsSync(join(f.workspace, "new.txt"))).toBe(false)
      expect(() => host.configure(f.pending)).toThrow()
      rmSync(f.runDir, { recursive: true, force: true })
      const cold = f.host()
      cold.configure(receipt)
      expect(await cold.prepare()).toEqual(receipt)
      expect(f.clones()).toBe(1)
    } finally { f.close() }
  })

  test("refuses a commit lost after a branch rewrite before copying any checkout", async () => {
    const f = fixture()
    try {
      f.command(["checkout", "--orphan", "replaced"])
      f.command(["commit", "-m", "unrelated root"])
      f.command(["push", f.bare, "+HEAD:main"])
      const host = f.host()
      host.configure({ ...f.pending, expectedBaseCommit: f.baseCommit })
      await expect(host.prepare()).rejects.toThrow()
      expect(existsSync(join(f.workspace, ".git"))).toBe(false)
      expect(existsSync(join(f.workspace, "README.md"))).toBe(false)
      expect(existsSync(join(f.stateRoot, "workspace-repository.json"))).toBe(false)
    } finally { f.close() }
  })

  test("clones a private repository with a one-shot header and leaves no credential behind", async () => {
    const f = fixture()
    try {
      const token = `gpx_${"a".repeat(64)}`
      const seen: Array<{ args: string[]; environment?: RepositoryCloneEnvironment }> = []
      const host = new WorkspaceRepositoryHost({
        workspace: f.workspace, stateRoot: f.stateRoot, runDir: f.runDir,
        perform: input => executeRepositoryAction(input, async (args, cwd, environment) => {
          seen.push({ args, ...(environment ? { environment } : {}) })
          return f.run(args, cwd, environment)
        }),
        authorization: () => token,
      })
      host.configure(f.pending)
      await host.prepare()
      const header = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`
      const cloneCall = seen.find(call => call.args.includes("clone"))
      const clone = cloneCall?.args ?? []
      expect(clone.some(argument => argument.includes(token) || argument.includes(header) || argument.toLowerCase().includes("extraheader"))).toBe(false)
      expect(clone).toContain("clone")
      expect(cloneCall?.environment).toEqual({
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "url.http://git.aboiteau/.insteadOf",
        GIT_CONFIG_VALUE_0: "https://github.com/",
        GIT_CONFIG_KEY_1: "http.http://git.aboiteau/.extraheader",
        GIT_CONFIG_VALUE_1: header,
      })
      expect(seen.filter(call => !call.args.includes("clone")).every(call => call.environment === undefined)).toBe(true)
      const config = readFileSync(join(f.workspace, ".git", "config"), "utf8")
      expect(config).not.toContain("extraheader")
      expect(config).not.toContain("AUTHORIZATION")
      expect(readFileSync(join(f.runDir, "workspace-repository.json"), "utf8")).not.toContain(token)
    } finally { f.close() }
  })

  test("publishes the reviewed object with an exact lease outside the agent checkout", async () => {
    const f = fixture()
    try {
      const token = `gpx_${"a".repeat(64)}`
      const pushes: string[][] = []
      const host = new WorkspaceRepositoryHost({
        workspace: f.workspace, stateRoot: f.stateRoot, runDir: f.runDir,
        perform: input => {
          if (input.action === "publish") expect(input.authorization).toBeUndefined()
          return f.perform(input)
        },
        publishGit: async (args, cwd) => {
          if (args.includes("push")) {
            expect(cwd).not.toBe(f.workspace)
            pushes.push(args)
          }
          return f.command(args.map(arg => arg === f.pending.repository ? f.bare : arg), cwd)
        },
      })
      host.configure(f.pending)
      const binding = await host.prepare()
      const baseTree = f.command(["rev-parse", "HEAD^{tree}"], f.workspace)
      const revision = { bindingID: binding.bindingID, base: binding.baseCommit, commit: binding.baseCommit, tree: baseTree, remoteHead: null }
      await expect(host.publishBranch(revision, token)).rejects.toThrow()
      expect(pushes).toHaveLength(0)
      f.command(["config", "user.name", "Fixture"], f.workspace)
      f.command(["config", "user.email", "fixture@example.invalid"], f.workspace)
      f.command(["config", "remote.origin.pushurl", "https://github.com/example/unreviewed"], f.workspace)
      writeFileSync(join(f.workspace, "work.txt"), "work\n")
      f.command(["add", "work.txt"], f.workspace)
      f.command(["commit", "-m", "work"], f.workspace)
      const reviewed = { ...revision, commit: f.command(["rev-parse", "HEAD"], f.workspace), tree: f.command(["rev-parse", "HEAD^{tree}"], f.workspace) }
      await expect(host.publishBranch({ ...reviewed, tree: baseTree }, token)).rejects.toThrow()
      await expect(host.publishBranch({ ...reviewed, bindingID: randomUUID() }, token)).rejects.toThrow()
      expect(pushes).toHaveLength(0)
      expect(await host.publishBranch(reviewed, token)).toEqual({ commit: reviewed.commit, pushed: true })
      const ref = "refs/heads/aboiteau/task"
      expect(pushes[0]).toContain(`--force-with-lease=${ref}:`)
      expect(pushes[0]).toContain(`${reviewed.commit}:${ref}`)
      expect(pushes[0]).toContain(f.pending.repository)
      expect(pushes[0]).not.toContain("origin")
      expect(f.command(["--git-dir", f.bare, "rev-parse", ref])).toBe(reviewed.commit)
      f.command(["commit", "--allow-empty", "-m", "later work"], f.workspace)
      await expect(host.publishBranch({ ...reviewed, remoteHead: reviewed.commit }, token)).rejects.toThrow()
      expect(f.command(["--git-dir", f.bare, "rev-parse", ref])).toBe(reviewed.commit)
      expect(pushes).toHaveLength(1)

      const updated = { ...reviewed, commit: f.command(["rev-parse", "HEAD"], f.workspace), remoteHead: reviewed.commit }
      expect(await host.publishBranch(updated, token)).toEqual({ commit: updated.commit, pushed: true })
      expect(pushes.at(-1)).toContain(`--force-with-lease=${ref}:${reviewed.commit}`)
      expect(f.command(["--git-dir", f.bare, "rev-parse", ref])).toBe(updated.commit)

      f.command(["switch", "-c", "independent-work", f.baseCommit], f.workspace)
      f.command(["commit", "--allow-empty", "-m", "independent work"], f.workspace)
      const divergent = f.command(["rev-parse", "HEAD"], f.workspace)
      f.command(["push", "--force", f.bare, `${divergent}:${ref}`], f.workspace)
      f.command(["switch", f.pending.workingBranch], f.workspace)
      await expect(host.publishBranch({ ...updated, remoteHead: divergent }, token)).rejects.toThrow()
      expect(f.command(["--git-dir", f.bare, "rev-parse", ref])).toBe(divergent)
      expect(pushes).toHaveLength(2)
      expect(readFileSync(join(f.runDir, "workspace-repository.json"), "utf8")).not.toContain(token)
    } finally { f.close() }
  }, 20_000)

  test("preserves a remote branch that appeared after the reviewed absent-head expectation", async () => {
    const f = fixture()
    try {
      const ref = "refs/heads/aboiteau/task", token = `gpx_${"a".repeat(64)}`
      const host = new WorkspaceRepositoryHost({
        workspace: f.workspace, stateRoot: f.stateRoot, runDir: f.runDir, perform: f.perform,
        publishGit: async (args, cwd) => {
          if (args.includes("push")) f.command(["push", f.bare, `${f.baseCommit}:${ref}`])
          return f.command(args.map(arg => arg === f.pending.repository ? f.bare : arg), cwd)
        },
      })
      host.configure(f.pending)
      const binding = await host.prepare()
      f.command(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "work"], f.workspace)
      const revision = { bindingID: binding.bindingID, base: binding.baseCommit, remoteHead: null,
        commit: f.command(["rev-parse", "HEAD"], f.workspace), tree: f.command(["rev-parse", "HEAD^{tree}"], f.workspace) }
      await expect(host.publishBranch(revision, token)).rejects.toThrow()
      expect(f.command(["--git-dir", f.bare, "rev-parse", ref])).toBe(f.baseCommit)
    } finally { f.close() }
  })

  test("refuses an authorization value that is not a GitHub token before any Git runs", async () => {
    const f = fixture()
    try {
      let ran = false
      await expect(executeRepositoryAction(
        { action: "clone", workspace: f.workspace, staging: `/tmp/aboiteau-bound-${randomUUID()}`, binding: f.pending, authorization: "not-a-token\n" },
        async () => { ran = true; return "" },
      )).rejects.toThrow()
      expect(ran).toBe(false)
    } finally { f.close() }
  })

  test("refuses an existing unowned checkout or file without mutation", async () => {
    const f = fixture()
    try {
      writeFileSync(join(f.workspace, "existing.txt"), "retain")
      const host = f.host(); host.configure(f.pending)
      await expect(host.prepare()).rejects.toThrow()
      expect(readFileSync(join(f.workspace, "existing.txt"), "utf8")).toBe("retain")
      expect(f.clones()).toBe(0)
      expect(existsSync(join(f.runDir, "workspace-repository.json"))).toBe(false)
    } finally { f.close() }
  })

  test("an interrupted copy remains blocked after restart and is never automatically repeated", async () => {
    const f = fixture()
    try {
      let copies = 0
      const host = new WorkspaceRepositoryHost({ workspace: f.workspace, stateRoot: f.stateRoot, runDir: f.runDir, perform: async input => {
        if (input.action === "copy") {
          copies++
          expect(JSON.parse(readFileSync(join(f.runDir, "workspace-repository.json"), "utf8")).phase).toBe("copying")
          writeFileSync(join(f.workspace, "partial.txt"), "partial")
          throw new Error("synthetic interrupted copy")
        }
        return f.perform(input)
      } })
      host.configure(f.pending)
      await expect(host.prepare()).rejects.toThrow()
      const retry = f.host(); retry.configure(f.pending)
      await expect(retry.prepare()).rejects.toThrow()
      expect(copies).toBe(1)
      expect(readFileSync(join(f.workspace, "partial.txt"), "utf8")).toBe("partial")
    } finally { f.close() }
  })

  test("cold mirror adoption requires trusted bound identity and matching base; pending cannot adopt", async () => {
    const f = fixture()
    try {
      const host = f.host(); host.configure(f.pending); const receipt = await host.prepare()
      rmSync(f.runDir, { recursive: true, force: true })
      const pending = f.host(); pending.configure(f.pending)
      await expect(pending.prepare()).rejects.toThrow()
      const cold = f.host(); cold.configure(receipt)
      expect(await cold.prepare()).toEqual(receipt)
      writeFileSync(join(f.stateRoot, "workspace-repository.json"), JSON.stringify({ ...receipt, bindingID: randomUUID() }))
      await expect(cold.prepare()).rejects.toThrow()
    } finally { f.close() }
  })

  test("rejects changed binding, wrong branch and multiple origin URLs", async () => {
    const f = fixture()
    try {
      const host = f.host(); host.configure(f.pending); const receipt = await host.prepare()
      expect(() => host.configure({ ...receipt, workingBranch: "different" })).toThrow()
      f.command(["checkout", "-b", "different"], f.workspace)
      await expect(host.prepare()).rejects.toThrow()
      f.command(["checkout", f.pending.workingBranch], f.workspace)
      f.command(["config", "--add", "remote.origin.url", f.pending.repository], f.workspace)
      await expect(host.prepare()).rejects.toThrow()
    } finally { f.close() }
  })

  test("mirror publication replaces a concurrent symlink without writing its target", async () => {
    const f = fixture()
    try {
      const outside = join(f.root, "protected.txt"); writeFileSync(outside, "unchanged")
      let verified = 0
      const host = new WorkspaceRepositoryHost({ workspace: f.workspace, stateRoot: f.stateRoot, runDir: f.runDir, perform: async input => {
        const result = await f.perform(input)
        if (input.action === "verify" && ++verified === 2) symlinkSync(outside, join(f.stateRoot, "workspace-repository.json"))
        return result
      } })
      host.configure(f.pending); const receipt = await host.prepare()
      expect(readFileSync(outside, "utf8")).toBe("unchanged")
      expect(JSON.parse(readFileSync(join(f.stateRoot, "workspace-repository.json"), "utf8"))).toEqual(receipt)
    } finally { f.close() }
  })

  test("rejects core.worktree redirecting Git outside the selected workspace", async () => {
    const f = fixture()
    try {
      const host = f.host(); host.configure(f.pending); await host.prepare()
      const other = join(f.root, "other-worktree"); mkdirSync(other)
      f.command(["config", "core.worktree", other], f.workspace)
      await expect(host.prepare()).rejects.toThrow()
    } finally { f.close() }
  })

  test("production verification ignores replacement refs that would fake base ancestry", async () => {
    const f = fixture()
    try {
      const host = f.host(); host.configure(f.pending); const receipt = await host.prepare()
      f.command(["config", "user.name", "Fixture"], f.workspace); f.command(["config", "user.email", "fixture@example.invalid"], f.workspace)
      const unrelated = f.command(["commit-tree", "HEAD^{tree}", "-m", "unrelated root"], f.workspace)
      // The test writes the replacement explicitly; production Git must ignore it.
      f.command(["replace", "--graft", "HEAD", unrelated], f.workspace)
      await expect(executeRepositoryAction({ action: "verify", workspace: f.workspace, staging: `/tmp/aboiteau-bound-${randomUUID()}`, binding: { ...receipt, baseCommit: unrelated } })).rejects.toThrow()
      mkdirSync(join(f.workspace, ".git", "info"), { recursive: true })
      writeFileSync(join(f.workspace, ".git", "info", "grafts"), `${f.baseCommit} ${unrelated}\n`)
      await expect(executeRepositoryAction({ action: "verify", workspace: f.workspace, staging: `/tmp/aboiteau-bound-${randomUUID()}`, binding: { ...receipt, baseCommit: unrelated } })).rejects.toThrow()
    } finally { f.close() }
  })

  test("account seeds reject root binding receipts and temporary mirror names", () => {
    expect(accountSeedContainsStow("./workspace-repository.json\n")).toBe(true)
    expect(accountSeedContainsStow("././workspace-repository.json.partial.tmp\n")).toBe(true)
    expect(accountSeedContainsStow("./workspace-repository.json/child\n")).toBe(true)
    expect(accountSeedContainsStow("./config/workspace-repository.json\n")).toBe(false)
  })
})
