import { expect, test } from "bun:test"
import { qualifyImages } from "../scripts/qualify-conversation-images"

const source = "a".repeat(40), commit = "b".repeat(40)
const oldDigest = "sha256:" + "1".repeat(64), nextDigest = "sha256:" + "2".repeat(64)
const oldID = "sha256:" + "3".repeat(64), nextID = "sha256:" + "4".repeat(64)
const account = "c".repeat(32)
const repo = "registry.cloudflare.com/" + account + "/cf-opencode-conversation-"

function config(base: string, evented = base) {
  const images = { base: { image: repo + "base@" + base }, evented: { image: repo + "evented@" + evented } }
  return JSON.stringify({ account_id: account, containers: [{ class_name: "Conversation", images }] })
}

function fixture() {
  const responses = new Map([
    [`git show -s --format=%P ${commit}`, source],
    [`git merge-base --is-ancestor ${source} HEAD`, ""],
    [`git diff --name-only ${source} ${commit}`, "wrangler.jsonc"],
    [`git show ${source}:wrangler.jsonc`, config(oldDigest)],
    [`git show ${commit}:wrangler.jsonc`, config(nextDigest)],
    ["git rev-parse HEAD", source],
    ["git status --porcelain -- scripts runtime/opencode", ""],
    ["docker context inspect --format {{.Endpoints.docker.Host}}", "unix:///var/run/docker.sock"],
    ["docker info --format {{.OSType}}/{{.Architecture}}", "linux/x86_64"],
  ])
  const state = { changed: "", platform: "linux/amd64", fail: "", mismatched: false, alias: false, unlisted: false }
  const pulls: string[] = []
  const smokes: string[][] = []
  function inspect(ref: string) {
    const current = state.alias || ref.endsWith(oldDigest) || (state.mismatched && ref.includes("evented@"))
    return [current ? oldID : nextID, state.platform, JSON.stringify(state.unlisted ? [] : [ref])].join(" ")
  }
  function recordSmoke(command: string[], env?: Record<string, string>) {
    const args = env?.SOURCE_EVENTED ? [env.SOURCE_EVENTED, env.LEGACY_IMAGE ?? "", env.EVENTED_IMAGE ?? ""] : []
    smokes.push([...command, ...args])
    return ""
  }
  function run(command: string[], env?: Record<string, string>) {
    const line = command.join(" ")
    if (state.fail && line.includes(state.fail)) throw new Error("Probe failed")
    const answer = responses.get(line)
    if (answer !== undefined) return answer
    if (line.startsWith(`git diff --name-only ${source} HEAD --`)) return state.changed
    if (line.startsWith("docker image inspect ")) return inspect(command[3] ?? "")
    if (line.startsWith("docker pull --platform linux/amd64 ")) {
      pulls.push(command[4] ?? "")
      return ""
    }
    if (command[0] !== "bash") throw new Error("Unexpected command " + line)
    return recordSmoke(command, env)
  }
  return { state, responses, pulls, smokes, verify: () => qualifyImages(commit, run) }
}

test("qualifies four digest paths and uses the resolved IDs for cold restore, upgrade and rollback", () => {
  const f = fixture()
  expect(f.verify()).toMatchObject({ current: { id: oldID }, candidate: { id: nextID }, coldRestore: true, midTurnRestore: true, upgrade: true, rollback: true })
  expect(f.pulls).toEqual([oldDigest, nextDigest].flatMap(d => [repo + "base@" + d, repo + "evented@" + d]))
  expect(f.smokes).toEqual([
    ["bash", "scripts/smoke-container.sh", "--existing-image", nextID],
    ["bash", "scripts/smoke-turn-loss.sh", nextID],
    ["bash", "scripts/smoke-evented-runtime.sh", "1", oldID, nextID],
    ["bash", "scripts/smoke-evented-runtime.sh", "1", nextID, oldID],
  ])
})

test("rejects a split pair, tag, wrong repository, changed account or unrelated config edit before pulling", () => {
  for (const proposed of [
    config(nextDigest, oldDigest), config("latest"), config(nextDigest).replace("evented@", "base@"),
    config(nextDigest).replaceAll(account, "d".repeat(32)), config(nextDigest).replace('{"account_id"', '{"name":"other","account_id"'),
  ]) {
    const f = fixture()
    f.responses.set(`git show ${commit}:wrangler.jsonc`, proposed)
    expect(f.verify).toThrow()
    expect(f.pulls).toHaveLength(0)
  }
})

test("fails before executing any image when source, architecture, digest or registry access is uncertain", () => {
  for (const issue of [
    { changed: "src/index.ts" }, { platform: "linux/arm64" }, { unlisted: true }, { alias: true },
    { mismatched: true }, { fail: "evented@" + nextDigest }, { fail: "merge-base" },
  ]) {
    const f = fixture()
    Object.assign(f.state, issue)
    expect(f.verify).toThrow()
    expect(f.smokes).toHaveLength(0)
  }
})

test("fails closed on an unqualified daemon, additional source files or failed recovery", () => {
  const host = fixture(), diff = fixture(), smoke = fixture(), socket = fixture(), dirty = fixture()
  socket.responses.set("docker context inspect --format {{.Endpoints.docker.Host}}", "ssh://remote")
  dirty.responses.set("git status --porcelain -- scripts runtime/opencode", " M scripts/smoke-container.sh")
  host.responses.set("docker info --format {{.OSType}}/{{.Architecture}}", "linux/aarch64")
  diff.responses.set(`git diff --name-only ${source} ${commit}`, "wrangler.jsonc\nsrc/index.ts")
  smoke.state.fail = "smoke-evented-runtime"
  for (const f of [host, diff, socket, dirty]) {
    expect(f.verify).toThrow()
    expect(f.pulls).toHaveLength(0)
  }
  expect(smoke.verify).toThrow()
  expect(smoke.smokes).toHaveLength(2)
  const loss = fixture()
  loss.state.fail = "smoke-turn-loss"
  expect(loss.verify).toThrow()
  expect(loss.smokes).toHaveLength(1)
})
