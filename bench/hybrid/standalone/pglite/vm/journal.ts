import { mkdirSync, readFileSync, writeSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { openAuthority, provision } from '../journal/authority'

// This entry runs only as init in the guest. Keep the real fixture guard:
// the guest's dedicated ext4 disk is mounted directly at /tmp.
if (process.pid !== 1 || process.cwd() !== '/work' || Bun.version !== '1.4.5') throw new Error('Guest only')
const match = /\boracle=(journal-dir|journal-owner|ledger-barrier),(bootstrap|write|read),([a-f0-9]{32})\b/.exec(readFileSync('/proc/cmdline', 'utf8'))
if (!match) throw new Error('Missing journal oracle')
const [, engine, phase, token] = match
const root = '/tmp/port-journal-' + token
// ledger-barrier relies only on the production ledger's own checked directory
// barrier; journal-dir and journal-owner keep the prototype controller flush.
const options = { directorySync: engine !== 'ledger-barrier' }

function report(kind: string, result?: unknown): never {
  const payload = result === undefined ? '' : ' ' + JSON.stringify(result)
  writeSync(1, `${kind} ${engine} ${token}${payload}\n`)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  throw new Error('Interrupted observer')
}

async function bootstrap() {
  mkdirSync(root, { mode: 0o700 })
  if (engine === 'journal-owner') {
    const { provisionController } = await import('../journal/controller')
    await provisionController(root)
  } else await provision(root, options)
  // Unmount only on this initialization boot, never on the measured write.
  if (!Bun.spawnSync(['/bin/busybox', 'umount', '/tmp']).success) throw new Error('Seed unmount failed')
  report('SEEDED')
}

async function openOwner() {
  const { openController } = await import('../journal/controller')
  const controller = await openController(root)
  const { generation } = controller
  return {
    generation,
    reserve: (key: string, intent: string) => controller.reserve(generation, key, intent),
    lookup: (key: string) => controller.lookup(generation, key),
    events: () => controller.events(generation),
    async staleRejected() {
      const previous = process.env.PREVIOUS
      if (!previous) throw new Error('Missing prior generation')
      try {
        await controller.reserve(previous, 'op-2', 'reserve-2')
        return false
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith('Stale controller generation.')) throw error
        return true
      }
    },
  }
}

async function conflicts(submit: () => Promise<unknown>) {
  try {
    await submit()
    return false
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith('Request conflict.')) throw error
    return true
  }
}

async function check() {
  const authority = engine === 'journal-owner' ? await openOwner() : await openAuthority(root, options)
  const submit = () => authority.reserve('op-1', 'reserve-1')
  if (phase === 'write') {
    const entry = await submit()
    report('ACK', 'generation' in authority ? { generation: authority.generation, entry } : entry)
  }

  const before = await authority.events()
  const lookup = await authority.lookup('op-1') ?? null
  if (!lookup || before.length !== 1 || !isDeepStrictEqual(before[0], lookup)) {
    report('READ', { before, lookup }) // No replay of a missing request.
  }
  const replay = await submit()
  const conflict = await conflicts(() => authority.reserve('op-1', 'different-intent'))
  const fence = 'generation' in authority
    ? { generation: authority.generation, previous: process.env.PREVIOUS, staleRejected: await authority.staleRejected() }
    : {}
  report('READ', { before, lookup, replay, conflict, ...fence, after: await authority.events() })
}

if (phase === 'bootstrap') await bootstrap()
else await check()
