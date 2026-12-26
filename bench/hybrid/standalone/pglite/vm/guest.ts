import { Database } from 'bun:sqlite'
import { closeSync, fsyncSync, openSync, readFileSync, readdirSync, writeSync } from 'node:fs'

const seed = process.argv[2] === 'seed'

function parameters() {
  if (seed) {
    if (!/^\/tmp\/port456-vm-[\w-]+\/[a-z-]+\/seed$/.test(process.cwd()) || readdirSync('.').length) {
      throw new Error('Expected a fresh seed directory')
    }
    return { engine: process.argv[3], phase: 'seed', id: '' }
  }
  if (process.pid !== 1 || process.cwd() !== '/work') throw new Error('Guest only')
  const match = /\boracle=([a-z-]+),(write|read),([a-f0-9]{32})\b/.exec(readFileSync('/proc/cmdline', 'utf8'))
  if (!match) throw new Error('Missing receipt oracle')
  return { engine: match[1], phase: match[2], id: match[3] }
}

const { engine, phase, id } = parameters()
if (!engine || !/^(pg-default|pg-fsync|pg-syncfs|sqlite-full|sqlite-extra|sqlite-dir)$/.test(engine)) throw new Error('Unknown profile')
if (Bun.version !== '1.4.5') throw new Error('Wrong fixture version')

const directory = seed ? process.cwd() : '/data'
const schema = 'CREATE TABLE receipts(id text PRIMARY KEY); CREATE TABLE wakes(id text PRIMARY KEY);'
// The only interpolated value is the fixed-length hexadecimal token from the parent.
const commit = `BEGIN; INSERT INTO receipts VALUES('${id}'); INSERT INTO wakes VALUES('${id}'); COMMIT;`
const inspect = 'SELECT (SELECT id FROM receipts) AS receipt, (SELECT id FROM wakes) AS wake,' +
  ' (SELECT count(*) FROM receipts) AS receipts, (SELECT count(*) FROM wakes) AS wakes'

function report(result: unknown = null): never {
  const line = phase === 'write' ? `ACK ${engine} ${id}` : `READ ${engine} ${id} ${JSON.stringify(result)}`
  writeSync(1, line + '\n')
  // No close, checkpoint or further write. The outside observer stops the VM.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  throw new Error('Interrupted observer')
}

async function pglite() {
  const { PGlite } = await import('@electric-sql/pglite')
  const pkg = JSON.parse(readFileSync(import.meta.dir + '/node_modules/@electric-sql/pglite/package.json', 'utf8'))
  if (pkg.version !== '0.6.3') throw new Error('Wrong fixture version')
  return PGlite
}

async function pg() {
  const PGlite = await pglite()
  const explicit = engine !== 'pg-default'
  const db = await PGlite.create(directory + '/pg', {
    relaxedDurability: false,
    ...(explicit ? { startParams: PGlite.defaultStartParams.filter(x => x !== '-F') } : {}),
  })
  const { rows } = await db.query<{ fsync: string }>('SHOW fsync')
  if (rows[0]?.fsync !== (explicit ? 'on' : 'off')) throw new Error('Wrong fsync profile')
  if (seed) {
    await db.exec(schema + 'CHECKPOINT')
    return db.close()
  }
  if (phase === 'read') {
    const data = await db.query(inspect.replaceAll('count(*)', 'count(*)::int'))
    report(data.rows[0])
  }
  await db.exec(commit)
  if (engine === 'pg-syncfs') {
    // This path runs only in guest PID 1 after commit, never in the host seed.
    const flush = Bun.spawnSync(['/bin/busybox', 'sync', '-f', '/data'])
    if (!flush.success || flush.exitCode !== 0) throw new Error('Guest filesystem flush failed')
  }
  report()
}

function sqlite() {
  const db = new Database(directory + '/ledger.db', { create: seed, readwrite: true })
  const full = engine !== 'sqlite-extra'
  db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=' + (full ? 'FULL' : 'EXTRA'))
  const journal = db.query('PRAGMA journal_mode').get() as { journal_mode: string }
  const sync = db.query('PRAGMA synchronous').get() as { synchronous: number }
  if (journal.journal_mode !== 'delete' || sync.synchronous !== (full ? 2 : 3)) throw new Error('Wrong SQLite profile')
  if (seed) {
    db.exec(schema)
    return db.close()
  }
  if (phase === 'read') report(db.query(inspect).get())
  db.exec(commit)
  if (engine === 'sqlite-dir') {
    const fd = openSync(directory, 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }
  report()
}

if (engine.startsWith('pg-')) await pg()
else sqlite()
