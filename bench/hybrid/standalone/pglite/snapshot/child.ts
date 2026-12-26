import { closeSync, lstatSync, readdirSync, readFileSync, writeSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { acquire, Failure, pair, publish, recover } from './store'

const [, , action = '', rawId, count = '1'] = process.argv
const id = Number(rawId ?? (action === 'init' ? '0' : '1'))
const marker = process.env.PROBE_MARKER
if (!/^\/tmp\/port-snapshot-[a-zA-Z0-9]+$/.test(process.cwd()) || !marker ||
    !lstatSync('marker').isFile() || readFileSync('marker', 'utf8') !== marker) process.exit(2)

// A batch can have earlier replies on the wire when the current operation fails.
const progress: { key: string; phase: 'writing' | 'published' | 'acknowledged' } = {
  key: pair(id).key, phase: 'writing',
}

function classify(error: unknown) {
  if (progress.phase === 'acknowledged') {
    return new Failure('cleanup', 'Cleanup failed after reply. The original result still stands.')
  }
  if (progress.phase === 'published') {
    return new Failure('unknown', 'Outcome unknown. Check the original request before retrying.')
  }
  return error instanceof Failure ? error : new Failure('rejected', 'Request rejected before publication.')
}

function emit(kind: string, data: unknown = null) {
  writeSync(1, JSON.stringify({ kind, data }) + '\n')
}

function stop(): never {
  emit('ready')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  throw new Error('Interrupted')
}

async function init(fd: number, start: number) {
  if (!Number.isInteger(id) || id < 0 || id > 8 || readdirSync('.').length !== 1) {
    throw new Failure('restore', 'Initialization refused. Restore verified state instead of overwriting data.')
  }
  const db = await PGlite.create()
  await db.exec(`
    CREATE TABLE receipts(generation int PRIMARY KEY, key text UNIQUE NOT NULL,
      intent text NOT NULL, receipt text UNIQUE NOT NULL, state text NOT NULL);
    CREATE TABLE wakes(wake text PRIMARY KEY, receipt text UNIQUE NOT NULL REFERENCES receipts(receipt));
    CREATE TABLE filler(i int, data text);
    INSERT INTO filler SELECT i, md5(i::text) FROM generate_series(1, ${id * 32768}) AS i`)
  const bytes = await publish(fd, db, [])
  progress.phase = 'published'
  emit('initialized', { ms: performance.now() - start, generation: 0, bytes })
  progress.phase = 'acknowledged'
  await db.close()
}

type State = Awaited<ReturnType<typeof recover>>

async function request(fd: number, state: State, n: number) {
  const start = performance.now()
  const row = pair(n)
  progress.key = row.key
  progress.phase = 'writing'
  if (action === 'conflict') row.intent = 'different'
  const prior = state.rows.find(item => item.key === row.key)
  if (prior && prior.intent !== row.intent) throw new Failure('conflict', 'Original request has a different intent.')
  let bytes = 0
  if (!prior) {
    if (action === 'conflict') throw new Error('Missing original')
    state.generation++
    await state.db.transaction(async tx => {
      await tx.query('INSERT INTO receipts VALUES ($1,$2,$3,$4,$5)',
        [state.generation, row.key, row.intent, row.receipt, row.state])
      await tx.query('INSERT INTO wakes VALUES ($1,$2)', [row.wake, row.receipt])
      if (action === 'before-commit') stop()
    })
    state.rows.push(row)
    bytes = await publish(fd, state.db, state.rows, {
      fault: action, ...(action === 'before-pointer' ? { pause: stop } : {}),
    })
  }
  acknowledge(n, { row: prior ?? row, ms: performance.now() - start, generation: state.generation, replayed: !!prior, bytes })
}

function acknowledge(n: number, reply: unknown) {
  progress.phase = 'published'
  if (action === 'before-reply') stop()
  if (action === 'reply-error' && n === id + Number(count) - 1) throw new Error('Injected failed reply')
  emit('ack', reply)
  progress.phase = 'acknowledged'
  if (action === 'after-ack') stop()
}

const writes = ['commit', 'conflict', 'before-commit', 'before-pointer', 'before-reply', 'after-ack', 'sync-error', 'enospc', 'dir-sync-error',
  'reply-error', 'cleanup-error']

async function run(fd: number) {
  const start = performance.now()
  if (action === 'init') return init(fd, start)
  const state = await recover(fd)
  if (action === 'read') {
    emit('observed', { rows: state.rows, generation: state.generation, ms: performance.now() - start })
    progress.phase = 'acknowledged'
  } else {
    if (!writes.includes(action) || !Number.isSafeInteger(id) || id < 1 || id > 1e6 || !/^(?:[1-9]|10)$/.test(count)) {
      throw new Error('Invalid command')
    }
    for (let i = 0; i < Number(count); i++) await request(fd, state, id + i)
  }
  await state.db.close()
}

try {
  const fd = acquire()
  await run(fd)
  if (action === 'cleanup-error') throw new Error('Injected lock close failure')
  closeSync(fd)
} catch (error) {
  const failure = classify(error)
  emit(failure.kind, { message: failure.message, key: progress.key })
  process.exit(1) // Never reuse the in-memory database after a failed publication.
}
