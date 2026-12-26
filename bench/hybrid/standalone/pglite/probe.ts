import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { release } from 'node:os'
import { matches, traceCounts, type Pair } from './checks'

type Result = {
  id: string
  status: 'PASS' | 'FAIL' | 'BLOCKED'
  detail: string
  next: string
  evidence: Record<string, unknown>
}
type Settings = { postgres: string; fsync: string; full_page_writes: string; synchronous_commit: string }
const cases: Result[] = []
const inspect = 'Keep the current spending authority. Inspect the original request before retrying.'
const retry = 'Run with strace supporting --kill-on-exit and permission to trace child processes.'
const first = [{ receipt: 'receipt-1', wake: 'wake-1' }]

function record(id: string, status: Result['status'], detail: string, { next = inspect, evidence = {} }: Partial<Pick<Result, 'next' | 'evidence'>> = {}) {
  cases.push({ id, status, detail, next, evidence })
}

function mountInfo() {
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map(line => line.split(' '))
  const entry = mounts.find(m => m[4] === '/tmp') ?? mounts.find(m => m[4] === '/')
  if (!entry) throw new Error('No temp mount')
  return { filesystem: entry[entry.indexOf('-') + 1], mountOptions: entry[5].split(',') }
}

async function* messages(stdout: ReadableStream<Uint8Array>) {
  let pending = ''
  for await (const chunk of stdout) {
    pending += Buffer.from(chunk).toString()
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) yield JSON.parse(line)
  }
  if (pending) throw new Error('Incomplete child result')
}

async function runChild(root: string, mode: string, action: string, trace?: boolean) {
  const command = [process.execPath, import.meta.dir + '/child.ts', mode, action]
  if (trace) command.unshift('strace', '-f', '-y', '--kill-on-exit', '-e',
    'trace=fsync,fdatasync,syncfs,sync,msync,openat,open', '-o', 'trace')
  const child = Bun.spawn(command, {
    cwd: root, env: { PROBE_MARKER: readFileSync(root + '/marker', 'utf8') },
    stdin: 'ignore', stderr: 'ignore', stdout: 'pipe',
  })
  let timedOut = false
  let faultTimer: ReturnType<typeof setTimeout> | undefined
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000)
  let settings: Settings | undefined
  let observed: Pair[] | undefined
  const acknowledged: Pair[] = []
  const events = new Set<string>()
  try {
    for await (const { kind, data } of messages(child.stdout)) {
      events.add(kind)
      if (kind === 'ack') acknowledged.push(data)
      if (kind === 'settings') settings = data
      if (kind === 'observed') observed = data
      if (kind === 'ready') child.kill('SIGKILL')
      if (kind === 'injected') {
        faultTimer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, 5000)
      }
    }
    const exit = await child.exited
    return { events, settings, observed, acknowledged, timedOut, exit, signal: child.signalCode }
  } finally {
    clearTimeout(faultTimer)
    clearTimeout(timeout)
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    await child.exited
  }
}

async function disposable(id: string, check: (root: string) => Promise<void>) {
  const root = mkdtempSync('/tmp/port-pglite-')
  try {
    writeFileSync(root + '/marker', crypto.randomUUID(), { mode: 0o600 })
    await check(root)
  } catch {
    record(id, 'FAIL', 'Child process or disposable fixture did not complete.', { next: 'Check Bun, free space and Linux permissions. ' + inspect })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const boundaries = {
  'before-commit': { ack: [], rows: [], outcome: 'not-committed' },
  'after-commit-before-ack': { ack: [], rows: first, outcome: 'unknown' },
  'after-ack': { ack: first, rows: first, outcome: 'acknowledged' },
  'next-open': { ack: first, rows: first, outcome: 'acknowledged' },
}

async function processLoss(mode: string, stage: keyof typeof boundaries) {
  const id = mode + '/' + stage
  await disposable(id, async root => {
    const { acknowledged, events, signal, settings } = await runChild(root, mode, stage)
    const { observed, exit } = await runChild(root, mode, 'read')
    const expected = boundaries[stage]
    const pass = validSettings(mode, settings) && signal === 'SIGKILL' && events.has('ready')
      && matches(expected.ack, acknowledged)
      && exit === 0 && observed && matches(expected.rows, observed)
    const detail = stage === 'after-commit-before-ack'
      ? 'Commit survived process loss without an acknowledgement; outcome remains unknown to the caller.'
      : 'Restart matched the expected commit boundary and parent acknowledgement ledger.'
    record(id, pass ? 'PASS' : 'FAIL', pass ? detail :
      'Interruption or recovered receipt and wake IDs did not match the expected boundary.',
      { evidence: {
        ...settings, signal, acknowledged, observed,
        callerOutcome: expected.outcome,
      } })
  })
}

function validSettings(mode: string, settings?: Settings) {
  return settings?.fsync === (mode === 'default' ? 'off' : 'on')
    && settings.synchronous_commit === 'on' && settings.full_page_writes === 'on'
}

async function synchronization(mode: string) {
  const id = mode + '/sync'
  await disposable(id, async root => {
    const trace = !!Bun.which('strace')
    const { exit, settings, acknowledged } = await runChild(root, mode, 'sync', trace)
    if (trace && exit !== 0 && !settings) {
      record(id, 'BLOCKED', 'The trace could not start.', { next: retry })
      return
    }
    if (exit || !matches(first, acknowledged) || !validSettings(mode, settings)) {
      record(id, 'FAIL', 'Unexpected settings, checkpoint or close failure.', { evidence: { ...settings } })
      return
    }
    if (!trace) {
      record(id, 'BLOCKED', 'strace unavailable. Settings only.', { next: retry, evidence: { ...settings } })
      return
    }
    recordTrace(id, root, settings)
  })
}

function recordTrace(id: string, root: string, settings?: Settings) {
  const counts = traceCounts(readFileSync(root + '/trace', 'utf8'), root)
  const pass = counts.controlSync === 1 && counts.dbOpens > 0
  record(id, pass ? 'PASS' : 'FAIL', pass ? 'Trace captured database opens and a separate positive fsync control.' :
    'Trace lacked database activity or a valid positive control.',
    { next: pass ? 'Inspect persistence separately.' : retry, evidence: { ...settings, ...counts } })
}

async function injectedFailure(action: string) {
  const id = 'injected-' + action
  await disposable(id, async root => {
    const { acknowledged, events, exit, signal, timedOut } = await runChild(root, 'default', action)
    const { observed, exit: readExit } = await runChild(root, 'default', 'read')
    const injected = events.has('injected')
    const rejected = events.has('rejected')
    const evidence = { injected, rejected, acknowledged, observed, timedOut, signal }
    if (!injected || !matches(first, acknowledged) || readExit || !observed || !matches(acknowledged, observed)) {
      record(id, 'FAIL', 'Injection did not run or recovered pairs differed from the expected acknowledgement.', { evidence })
    } else if (timedOut && signal === 'SIGKILL') {
      record(id, 'BLOCKED', 'No completion within 5 seconds of the injected write failure. Only the first pair survived SIGKILL.', { evidence })
    } else if (!exit && rejected) {
      record(id, 'PASS', 'A synthetic NodeFS write failure rejected the second transaction and preserved the first.', { evidence })
    } else {
      record(id, 'FAIL', 'No controlled refusal of the injected write error.', { evidence })
    }
  })
}

async function faults() {
  await injectedFailure('enospc')
  await injectedFailure('wal-enospc')
  await disposable('corrupt-directory', async root => {
    const setup = await runChild(root, 'default', 'seed')
    if (setup.exit || !matches(first, setup.acknowledged)) throw new Error('Invalid setup')
    truncateSync(root + '/db/global/pg_control')
    const result = await runChild(root, 'default', 'corrupt')
    const pass = !result.exit && result.events.has('rejected')
    record('corrupt-directory', pass ? 'PASS' : 'FAIL', pass ? 'Opening a truncated pg_control was rejected.' :
      'No controlled refusal of a truncated pg_control.', { next: 'Isolate the directory and recover from a verified backup.' })
  })
}

const verdict = 'Durability unproven. Keep budgets and approvals on the current store.'
const host = { platform: process.platform, arch: process.arch, kernel: release(), bun: Bun.version,
  pglite: 'unknown', filesystem: 'unknown', vfs: 'NodeFS', relaxedDurability: false }
try {
  Object.assign(host, mountInfo())
  host.pglite = (await Bun.file(import.meta.dir + '/node_modules/@electric-sql/pglite/package.json').json()).version
  if (host.platform !== 'linux' || host.bun !== '1.4.5' || host.pglite !== '0.6.3') throw new Error('Unsupported host')
  for (const mode of ['default', 'fsync-on']) {
    for (const stage of ['before-commit', 'after-commit-before-ack', 'after-ack', 'next-open'] as const) await processLoss(mode, stage)
    await synchronization(mode)
  }
  await faults()
} catch {
  record('environment', 'FAIL', 'Diagnostic prerequisites or cleanup failed.', { next: 'Check Linux, the temporary mount, Bun 1.4.5 and the frozen install.' })
}
const traces = cases.filter(c => c.id.endsWith('/sync') && c.status === 'PASS')
const noSync = traces.length === 2 && traces.every(({ evidence: e }) =>
  e.dbSync === 0 && e.dbSyncOpens === 0 && e.msync === 0 && e.sync === 0 && e.syncfs === 0)
record('persistence', 'BLOCKED', noSync ? 'Neither configuration showed a database sync, even with CHECKPOINT and close.' :
  'Ordered persistence to media remains unverified.', { next: 'Verify file and directory ordering and propagation of write errors.' })
record('disk-full', 'BLOCKED', 'Real disk exhaustion untested.', { next: 'Repeat on a bounded disposable volume isolated from the host.' })
record('power-loss', 'BLOCKED', 'Process interruption cannot establish machine-loss safety.',
  { next: 'Reset a disposable VM and compare recovered pairs to acknowledgements logged outside that VM.' })
console.error(verdict)
console.error('Process-only diagnostic. Separate guest resets lost acknowledged receipts and wakes on PGlite NodeFS even with fsync on, and on plain SQLite DELETE/FULL. See vm/README.md.')
console.error('For the separate full-volume test on a capped Linux tmpfs, see volume/README.md.')
console.error(inspect)
for (const c of cases) console.error(c.status, c.id, c.detail, c.next === inspect ? '' : c.next)
console.log(JSON.stringify({ version: 1, verdict, eligible: false, host, cases }, null, 2))
// Only a diagnostic without flags may succeed. Qualification stays closed.
process.exitCode = process.argv.length > 2 || cases.some(c => c.status === 'FAIL') ? 1 : 0
