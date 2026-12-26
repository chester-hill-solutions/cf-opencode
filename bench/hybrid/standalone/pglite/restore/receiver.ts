import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs"
import { restoreSealed, result, type Delivery } from "./envelope"

const limits = { reference: 1024, receipts: 16_384, archive: 256 * 1024, key: 32 }

function read(root: string, part: keyof Delivery) {
  const fd = openSync(root + "/" + part, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() ||
        (info.mode & 0o777) !== 0o600 || info.size > limits[part]) throw new Error("Unsafe delivery")
    const bytes = readFileSync(fd)
    if (bytes.length !== info.size) throw new Error("Delivery changed")
    return bytes
  } finally {
    closeSync(fd)
  }
}

function readKey(root: string) {
  try {
    return read(root, "key")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

// The public command never accepts a path. Tests supply a private fixture.
export async function receive(root: string) {
  let key: Buffer | undefined
  try {
    const info = lstatSync(root)
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) return result("invalid")
    key = readKey(root)
    return await restoreSealed({
      archive: read(root, "archive"), reference: read(root, "reference"), receipts: read(root, "receipts"), key,
    })
  } catch {
    return result("invalid")
  } finally {
    key?.fill(0)
  }
}
