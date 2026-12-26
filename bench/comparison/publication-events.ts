import { closeSync, existsSync, readSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

// Linux inotify_event records have a 16-byte header followed by a padded name.
const MODIFY = 0x2, MOVED_FROM = 0x40, MOVED_TO = 0x80, CREATE = 0x100, DELETE = 0x200
const DELETE_SELF = 0x400, MOVE_SELF = 0x800, UNMOUNT = 0x2000, OVERFLOW = 0x4000, IGNORED = 0x8000
const NONBLOCK = 0x800, CLOEXEC = 0x80000

function* watchEvents(fd: number, watch: number) {
  const buffer = Buffer.alloc(64 * 1024)
  for (;;) {
    const count = readSync(fd, buffer, 0, buffer.length, null)
    if (!count) throw new Error("Publication watch ended early")
    for (let offset = 0; offset < count;) {
      if (offset + 16 > count) throw new Error("Truncated publication event")
      const wd = buffer.readInt32LE(offset)
      const mask = buffer.readUInt32LE(offset + 4)
      const cookie = buffer.readUInt32LE(offset + 8)
      const length = buffer.readUInt32LE(offset + 12)
      offset += 16
      if (wd !== watch || (mask & (UNMOUNT | OVERFLOW | DELETE_SELF | MOVE_SELF))) {
        throw new Error("Publication watch lost events")
      }
      if (mask & IGNORED) return
      if (!length || offset + length > count) throw new Error("Invalid publication event name")
      const name = buffer.toString("utf8", offset, offset + length).split("\0", 1)[0]
      offset += length
      yield { mask, cookie, name }
    }
  }
}

function continuousPublication(events: ReturnType<typeof watchEvents>, destination: string) {
  const siblings = new Set<number>()
  let valid = true, published = false
  for (const { mask, cookie, name } of events) {
    if (name !== destination) {
      if (mask & MOVED_FROM) siblings.add(cookie)
      continue
    }
    // Drain the entire queue even after a violation. A lost watch must fail
    // qualification as an observation error, never as a successful rejection.
    if (mask & (DELETE | MOVED_FROM | CREATE | MODIFY)) valid = false
    if (mask & MOVED_TO) {
      if (published || !siblings.has(cookie)) valid = false
      published = true
    }
  }
  if (valid && !published) return undefined
  return valid
}

async function systemInotify() {
  const { dlopen } = await import("bun:ffi")
  const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : undefined
  if (!arch || process.platform !== "linux") throw new Error("Publication grading requires Linux x64/arm64 with glibc")
  const libc = [`/lib/${arch}-linux-gnu/libc.so.6`, "/lib64/libc.so.6", "/usr/lib/libc.so.6", "/lib/libc.so.6"].find(existsSync)
  if (!libc) throw new Error("Missing system glibc for publication observer")
  return dlopen(libc, {
    inotify_init1: { args: ["int"], returns: "int" },
    inotify_add_watch: { args: ["int", "ptr", "u32"], returns: "int" },
    inotify_rm_watch: { args: ["int", "int"], returns: "int" },
  })
}

type Invoke = (preload?: string) => Promise<number>

export async function observePublication(output: string, invoke: Invoke, portable: boolean) {
  if (portable || process.platform === "darwin") return observePortable(invoke)

  const library = await systemInotify()
  const { inotify_init1, inotify_add_watch, inotify_rm_watch } = library.symbols
  const fd = inotify_init1(NONBLOCK | CLOEXEC)
  try {
    if (fd < 0) throw new Error("Cannot open publication observer")
    const mask = DELETE_SELF | MOVE_SELF | MODIFY | MOVED_FROM | MOVED_TO | CREATE | DELETE
    const watch = inotify_add_watch(fd, Buffer.from(dirname(output) + "\0"), mask)
    if (watch < 0) throw new Error("Cannot watch publication directory")
    const code = await invoke()
    // Watch removal enqueues IN_IGNORED after earlier events, providing a
    // deterministic end marker without relying on callback or timer ordering.
    if (inotify_rm_watch(fd, watch) !== 0) throw new Error("Publication observer lost watch")
    return { code, continuous: continuousPublication(watchEvents(fd, watch), basename(output)) }
  } finally {
    if (fd >= 0) closeSync(fd)
    library.close()
  }
}

// Local Darwin qualification covers the ordinary Bun/Node CLI operations.
// This is a trusted-controls check, not a kernel witness for arbitrary programs.
const portablePreload = String.raw`
import { mock } from "bun:test"
import fs from "node:fs"
import fsp from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
const output = process.argv[3]
const path = value => resolve(value instanceof URL ? fileURLToPath(value) : String(value))
let gap = false, observed = false, staged, failed = false
function wrap(fn, operation) {
  return function(...args) {
    try {
      const source = path(operation === "delete" ? this.name : args[0])
      if (source === output) gap = true
      if (operation === "rename" && path(args[1]) === output) {
        if (observed || dirname(source) !== dirname(output) || !fs.existsSync(output)) gap = true
        staged = fs.readFileSync(source)
        observed = true
      }
    } catch { failed = true }
    return Reflect.apply(fn, this, args)
  }
}
function observe(api) {
  return { ...api, rename: wrap(api.rename, "rename"), rm: wrap(api.rm, "remove"), unlink: wrap(api.unlink, "remove") }
}
const promises = observe(fsp)
const sync = { ...observe(fs), promises, renameSync: wrap(fs.renameSync, "rename"),
  rmSync: wrap(fs.rmSync, "remove"), unlinkSync: wrap(fs.unlinkSync, "remove") }
mock.module("node:fs/promises", () => ({ ...promises, default: promises }))
mock.module("node:fs", () => ({ ...sync, default: sync }))
const proto = Object.getPrototypeOf(Bun.file(output))
proto.delete = wrap(proto.delete, "delete")
process.on("exit", () => {
  const verdict = failed ? "failed" : gap ? "gap" : !observed ? "unknown" :
    staged.equals(fs.readFileSync(output)) ? "published" : "gap"
  fs.writeFileSync(import.meta.dir + "/result", verdict, { flag: "wx" })
})
`

async function observePortable(invoke: Invoke) {
  const root = await mkdtemp(join(tmpdir(), "r0-23-publication-"))
  try {
    const preload = join(root, "observer.mjs")
    await writeFile(preload, portablePreload)
    const code = await invoke(preload)
    const verdict = await readFile(join(root, "result"), "utf8")
    if (verdict === "unknown") return { code, continuous: undefined }
    if (verdict !== "published" && verdict !== "gap") throw new Error("Publication observer failed")
    return { code, continuous: verdict === "published" }
  } finally { await rm(root, { recursive: true, force: true }) }
}
