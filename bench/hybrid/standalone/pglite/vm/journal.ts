import { mkdirSync, readFileSync, writeSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { openAuthority, provision } from '../journal/authority'

// This entry runs only as init in the guest. Keep the real fixture guard:
// the guest's dedicated ext4 disk is mounted directly at /tmp.
if (process.pid !== 1 || process.cwd() !== '/work' || Bun.version !== '1.4.5') throw new Error('Guest only')
const match = /\boracle=journal-dir,(bootstrap|write|read),([a-f0-9]{32})\b/.exec(readFileSync('/proc/cmdline', 'utf8'))
if (!match) throw new Error('Missing journal oracle')
const [, phase, token] = match
const root = '/tmp/port-journal-' + token
const options = { directorySync: true }

function report(kind: string, result?: unknown): never {
  const payload = result === undefined ? '' : ' ' + JSON.stringify(result)
  writeSync(1, `${kind} journal-dir ${token}${payload}\n`)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  throw new Error('Interrupted observer')
}

async function bootstrap() {
  mkdirSync(root, { mode: 0o700 })
  await provision(root, options)
  // Unmount only on this initialization boot, never on the measured write.
  if (!Bun.spawnSync(['/bin/busybox', 'umount', '/tmp']).success) throw new Error('Seed unmount failed')
  report('SEEDED')
}

async function check() {
  const authority = await openAuthority(root, options)
  const submit = () => authority.reserve('op-1', 'reserve-1')
  if (phase === 'write') report('ACK', await submit())

  const before = await authority.events()
  const lookup = await authority.lookup('op-1') ?? null
  if (!lookup || before.length !== 1 || !isDeepStrictEqual(before[0], lookup)) {
    report('READ', { before, lookup }) // No replay of a missing request.
  }
  const replay = await submit()
  let conflict = false
  try {
    await authority.reserve('op-1', 'different-intent')
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith('Request conflict.')) throw error
    conflict = true
  }
  report('READ', { before, lookup, replay, conflict, after: await authority.events() })
}

if (phase === 'bootstrap') await bootstrap()
else await check()
