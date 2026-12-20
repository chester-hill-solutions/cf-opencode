import { closeSync, fsyncSync, openSync, readFileSync, readlinkSync, writeSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'

// Only the parent creates a disposable directory. Never take a database path from argv.
const [, , mode, action] = process.argv
const root = process.cwd()
if (!/^\/tmp\/port-pglite-[a-zA-Z0-9]+$/.test(root) ||
    readFileSync('marker', 'utf8') !== process.env.PROBE_MARKER) process.exit(2)

function emit(kind: string, data: unknown = null) {
  writeSync(1, JSON.stringify({ kind, data }) + '\n')
}

function stop() {
  emit('ready')
  // Keep the current transaction open until the external observer kills this process.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  throw new Error('Interrupted wait')
}

const options = {
  relaxedDurability: false,
  ...(mode === 'fsync-on' ? { startParams: PGlite.defaultStartParams.filter(x => x !== '-F') } : {}),
}

const db = await PGlite.create('./db', options).catch(error => {
  if (action === 'corrupt') {
    emit('rejected')
    process.exit(0)
  }
  throw error
})

async function commitPair(id = 1) {
  await db.transaction(async tx => {
    await tx.query('INSERT INTO receipts VALUES ($1)', ['receipt-' + id])
    await tx.query('INSERT INTO wakes VALUES ($1, $2)', ['wake-' + id, 'receipt-' + id])
    if (id === 2 && action === 'enospc') {
      await tx.exec("CREATE TABLE scratch(id int); INSERT INTO scratch VALUES (1)")
    }
    if (action === 'before-commit') stop()
  })
  // Model a process dying after PostgreSQL reports COMMIT but before the
  // caller can observe an acknowledgement. The parent ledger must stay empty.
  if (action === 'after-commit-before-ack') stop()
  emit('ack', { receipt: 'receipt-' + id, wake: 'wake-' + id })
}

if (action === 'read') {
  const result = await db.query(`
    SELECT r.id AS receipt, w.id AS wake FROM receipts r
    FULL JOIN wakes w ON r.id = w.receipt ORDER BY r.id, w.id`)
  emit('observed', result.rows)
} else if (action === 'corrupt') {
  emit('accepted')
} else {
  const result = await db.query(`
    SELECT current_setting('server_version') AS postgres,
      current_setting('fsync') AS fsync,
      current_setting('full_page_writes') AS full_page_writes,
      current_setting('synchronous_commit') AS synchronous_commit`)
  emit('settings', result.rows[0])
  await db.exec(`
    CREATE TABLE receipts(id text PRIMARY KEY);
    CREATE TABLE wakes(id text PRIMARY KEY, receipt text UNIQUE REFERENCES receipts(id))`)
  if (action === 'enospc' || action === 'wal-enospc') {
    // The pinned NodeFS adapter maps Node's ENOSPC through tryFSOperation.
    // Intercept a single write in this disposable instance, never fill the host.
    await commitPair()
    const nodefs = db.Module.NODEFS as unknown as {
      stream_ops: { write: (stream: { nfd: number }, ...args: unknown[]) => number }
      tryFSOperation(fn: () => never): never
    }
    const target = action === 'enospc' ? '/db/base/' : '/db/pg_wal/'
    const ops = nodefs.stream_ops
    const write = ops.write
    ops.write = function (stream: { nfd: number }, ...args: unknown[]) {
      if (readlinkSync('/proc/self/fd/' + stream.nfd).startsWith(root + target)) {
        ops.write = write
        emit('injected')
        return nodefs.tryFSOperation(() => { throw Object.assign(new Error(), { code: 'ENOSPC' }) })
      }
      return write.call(this, stream, ...args)
    }
    await commitPair(2).catch(() => emit('rejected'))
    process.exit(0)
  }
  await commitPair()
  if (action === 'after-ack') stop()
  if (action === 'next-open') {
    await db.transaction(async tx => {
      await tx.exec("INSERT INTO receipts VALUES ('receipt-2')")
      stop()
    })
  }
  await db.exec('CHECKPOINT')
}
await db.close()
if (action === 'sync') {
  const fd = openSync('./control', 'wx')
  writeSync(fd, 'ok')
  fsyncSync(fd)
  closeSync(fd)
}
