import { createHash } from "node:crypto"
import {
  closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readSync, writeFileSync, writeSync,
} from "node:fs"
import type { Entry } from "../journal/authority"
import { openController, provisionController } from "../journal/controller"
import { seal } from "../restore/envelope"
import { receive } from "../restore/receiver"

let stage = "guard"
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")
const limits = { archive: 256 * 1024, key: 32, reference: 1024, receipts: 16_384 }
type Device = keyof typeof limits

// Single bounded frame on a dedicated raw device. Never send a key or image to serial.
function transfer(name: Device, send?: Buffer) {
  const fd = openSync("/run/" + name, send ? "w" : "r")
  const frame = Buffer.alloc(Math.ceil((limits[name] + 4) / 512) * 512)
  try {
    if (send) {
      if (!send.length || send.length > limits[name]) throw new Error("Oversized frame")
      frame.writeUInt32BE(send.length)
      send.copy(frame, 4)
      if (writeSync(fd, frame) !== frame.length) throw new Error("Short write")
      fsyncSync(fd)
      return Buffer.alloc(0)
    }
    if (readSync(fd, frame) !== frame.length) throw new Error("Short read")
    const size = frame.readUInt32BE()
    if (!size || size > limits[name]) throw new Error("Invalid frame")
    return Buffer.from(frame.subarray(4, 4 + size))
  } finally {
    frame.fill(0)
    closeSync(fd)
  }
}

function event(type: string, data: unknown) {
  writeSync(1, "TRANSFER " + JSON.stringify([type, data]) + "\n")
}

async function produce(run: ReturnType<typeof crypto.randomUUID>, stale: boolean) {
  stage = "fixture"
  const root = mkdtempSync("/tmp/port-journal-")
  stage = "provision"
  await provisionController(root)
  const acks: Entry[] = []
  async function commit(ids: number[]) {
    stage = "owner"
    const owner = await openController(root)
    try {
      for (const id of ids) {
        stage = "reserve"
        const row = await owner.reserve(owner.generation, "op-" + id, "reserve-" + id)
        acks.push(row)
        event("ack", row)
      }
    } finally {
      await owner.close()
    }
  }
  await commit([1, 2])
  stage = "encrypt"
  const image = readFileSync(root + "/workspace-tools.sqlite")
  const manifest = { run, at: Date.now(), head: 2, sha256: digest(image) }
  const evidence = { run, acks, resolved: [] }
  const pin = digest(JSON.stringify([manifest, evidence]))
  const { archive, key } = await seal({ bundle: { image, manifest, evidence }, pin })
  if (!key) throw new Error("No key")
  try {
    stage = "write"
    transfer("archive", archive)
    transfer("key", key)
  } finally {
    key.fill(0)
  }
  event("closed", { manifest, bytes: archive.length, sha256: digest(archive) })
  if (stale) await commit([3])
}

async function restore(requested: string) {
  event("ready", null)
  stage = "inbox"
  const root = "/tmp/inbox"
  mkdirSync(root, { mode: 0o700 })
  for (const name of Object.keys(limits) as Device[]) {
    if (!existsSync("/run/" + name)) continue
    const data = transfer(name)
    try {
      writeFileSync(root + "/" + name, data, { flag: "wx", mode: 0o600 })
    } finally {
      data.fill(0)
    }
  }
  if (JSON.parse(readFileSync(root + "/reference", "utf8")).run !== requested) {
    event("observed", { outcome: "wrong-run", dispatchEnabled: false })
    return
  }
  const { next: _next, ...result } = await receive(root)
  event("observed", result)
}

try {
  if (!existsSync("/port456-guest") || process.cwd() !== "/work" || Bun.version !== "1.4.5") throw new Error("Guest only")
  stage = "ppid"
  if (process.ppid !== 1) throw new Error("Guest only")
  stage = "arguments"
  const args = /\boracle=transfer,(complete|stale|restore),([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\b/.exec(readFileSync("/proc/cmdline", "utf8"))
  if (!args) throw new Error("No trial")
  if (args[1] === "restore") await restore(args[2])
  else await produce(args[2] as ReturnType<typeof crypto.randomUUID>, args[1] === "stale")
} catch {
  event("failed", stage)
  process.exitCode = 1
}
