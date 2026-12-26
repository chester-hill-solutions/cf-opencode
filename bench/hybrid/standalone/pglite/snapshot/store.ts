import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, readFileSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'

export class Failure extends Error {
  constructor(readonly kind: string, message: string) { super(message) }
}

export function acquire() {
  const fd = openSync('.', 'r')
  // flock operates on the same open file description via inherited stdin.
  // The child's exit leaves our descriptor locked until close or process death.
  const lock = Bun.spawnSync(['/usr/bin/flock', '-n', '0'], { stdin: fd })
  if (!lock.success) throw new Failure('busy', 'Cannot acquire the writer lock. Check flock and the active writer.')
  return fd
}

export function pair(id: number) {
  return { key: 'op-' + id, intent: 'reserve-' + id, receipt: 'receipt-' + id, wake: 'wake-' + id, state: 'held' }
}
type Pair = ReturnType<typeof pair>

function digest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

function metadata(generation: number, bytes: Buffer) {
  return JSON.stringify({ generation, digest: digest(bytes) })
}

function regular(path: string) {
  if (!lstatSync(path).isFile()) throw new Error('Not a regular file')
  return readFileSync(path)
}

async function load(bytes: Buffer, generation: number) {
  const db = await PGlite.create({ loadDataDir: new Blob([new Uint8Array(bytes)]) })
  const { rows } = await db.query<Pair>(`
    SELECT r.key, r.intent, r.receipt, w.wake, r.state
    FROM receipts r FULL JOIN wakes w USING(receipt) ORDER BY r.generation`)
  if (rows.length !== generation || rows.some(row => JSON.stringify(row) !== JSON.stringify(pair(Number(row.key.slice(3)))))) {
    throw new Error('Unpaired state')
  }
  return { db, generation, rows }
}

export async function recover(fd: number) {
  try {
    const current = regular('CURRENT').toString()
    const { generation } = JSON.parse(current)
    const files = readdirSync('.').filter(name => name.endsWith('.tar'))
    if (!Number.isSafeInteger(generation) || generation < 0 || files.length !== generation + 1) {
      throw new Error('Invalid generation')
    }
    for (let i = 0; i <= generation; i++) {
      if (!lstatSync(i + '.tar').isFile()) throw new Error('Missing generation')
    }
    const bytes = regular(generation + '.tar')
    if (metadata(generation, bytes) !== current) throw new Error('Digest mismatch')
    const state = await load(bytes, generation)
    fsyncSync(fd) // Fence uncertain prior publication before replying to any retry.
    return state
  } catch {
    throw new Failure('restore', 'Stop. Restore a verified snapshot and reconcile original requests before resuming.')
  }
}

function persist(path: string, bytes: Buffer | string, fault = '') {
  const fd = openSync(path, 'wx', 0o600)
  try {
    if (fault === 'enospc') throw new Error('Injected ENOSPC')
    writeFileSync(fd, bytes)
    if (fault === 'sync-error') throw new Error('Injected sync failure')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

// No other calls enter this in-memory database during checkpoint/export.
export async function publish(fd: number, db: PGlite, rows: Pair[],
  { fault, pause }: { fault?: string; pause?: () => never } = {}) {
  const generation = rows.length
  const blob = await db.dumpDataDir('none', true)
  const bytes = Buffer.from(await blob.arrayBuffer())
  const temp = randomUUID() + '.part'
  const pointer = temp + '.head'
  persist(temp, bytes, fault)
  const copy = regular(temp)
  if (digest(copy) !== digest(bytes)) throw new Error('Snapshot write mismatch')
  const check = await load(copy, generation)
  await check.db.close()
  if (JSON.stringify(check.rows) !== JSON.stringify(rows)) throw new Error('Restored pairs differ')
  persist(pointer, metadata(generation, bytes))
  // Publish without overwriting immutable generations. A generation with no
  // matching pointer halts recovery instead of selecting an older snapshot.
  linkSync(temp, generation + '.tar')
  try {
    unlinkSync(temp)
    fsyncSync(fd)
    pause?.() // Optional interruption barrier for an external observer.
    renameSync(pointer, 'CURRENT')
    if (fault === 'dir-sync-error') throw new Error('Injected directory sync failure')
    fsyncSync(fd)
  } catch {
    throw new Failure('unknown', 'Outcome unknown. Check the original request before retrying.')
  }
  return bytes.length
}
