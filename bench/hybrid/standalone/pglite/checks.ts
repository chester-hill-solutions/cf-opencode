export type Pair = { receipt: string | null; wake: string | null }

export function matches(acknowledged: Pair[], observed: Pair[]): boolean {
  return acknowledged.length === observed.length && acknowledged.every(({ receipt, wake }, i) =>
    !!receipt && !!wake && observed[i].receipt === receipt && observed[i].wake === wake,
  )
}

// With strace -y the return descriptor identifies the actual file even on relative opens.
// Only successful calls count. Never attribute an address-only msync to a DB file.
export function traceCounts(trace: string, root: string) {
  const counts = { controlSync: 0, dbOpens: 0, dbSync: 0, dbSyncOpens: 0, msync: 0, sync: 0, syncfs: 0 }
  const isDb = (path: string) => path === root + '/db' || path.startsWith(root + '/db/')
  function countDescriptor(line: string) {
    const open = line.match(/\bopen(?:at)?\(.*\)\s+= \d+<([^>]+)>/)
    if (open && isDb(open[1])) {
      counts.dbOpens++
      if (/\bO_D?SYNC\b/.test(line)) counts.dbSyncOpens++
    }
    const file = line.match(/\b(fsync|fdatasync)\(\d+<([^>]+)>\)\s+= 0\b/)
    if (file && isDb(file[2])) counts.dbSync++
    if (file && file[1] === 'fsync' && file[2] === root + '/control') counts.controlSync++
  }
  for (const line of trace.split('\n')) {
    countDescriptor(line)
    if (/\bmsync\(.*\)\s+= 0\b/.test(line)) counts.msync++
    if (/\bsync\(\)\s+= 0\b/.test(line)) counts.sync++
    if (/\bsyncfs\(.*\)\s+= 0\b/.test(line)) counts.syncfs++
  }
  return counts
}
