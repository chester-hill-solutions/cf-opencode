const MARKER = "R1_7A_UPSTREAM_"
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_SCAN_BYTES = 64 * 1024 * 1024

/** Some Bun cache files exceed the one-read bound. Keep enough overlap to
 * detect a marker split across chunks, and fail closed on a short read. */
export function largeFileExposure(size: number, read: (chunk: Buffer) => number) {
  if (size > MAX_SCAN_BYTES) throw new Error("Scan limit exceeded")
  const buffer = Buffer.alloc(MAX_FILE_BYTES)
  const overlap = MARKER.length - 1
  let offset = 0
  let tail = 0
  let exposed = false
  while (offset < size) {
    const count = read(buffer.subarray(tail, tail + size - offset))
    if (count <= 0 || count > size - offset) throw new Error("Incomplete scan")
    const data = buffer.subarray(0, tail + count)
    exposed ||= data.includes(MARKER)
    tail = Math.min(overlap, data.length)
    data.copy(buffer, 0, data.length - tail)
    offset += count
  }
  if (read(buffer.subarray(0, 1)) !== 0) throw new Error("Changed during scan")
  return exposed
}

function errno(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined
}

export interface StateScanIO {
  entries(path: string): string[]
  inspect(path: string): { kind: "directory" | "file" | "other"; size: number }
  read(path: string): Uint8Array
  largeFileExposure?(path: string, size: number): boolean
}

export interface StateScanResult {
  exposed: boolean
  complete: boolean
  filesRead: number
  files: string[]
}

function scanContent(io: StateScanIO, path: string, size: number) {
  if (size <= MAX_FILE_BYTES) return Buffer.from(io.read(path)).includes(MARKER)
  if (!io.largeFileExposure) throw new Error("Bounded scanner unavailable")
  return io.largeFileExposure(path, size)
}

/** Walk every readable state entry; any unresolved failure makes the scan incomplete. */
export function scanStateFiles(root: string, io: StateScanIO): StateScanResult {
  const result: StateScanResult = { exposed: false, complete: true, filesRead: 0, files: [] }
  let scanned = 0
  const visit = (path: string, isRoot = false): void => {
    let entries: string[]
    try {
      entries = io.entries(path)
    } catch (error) {
      if (!(errno(error) === "ENOENT" && !isRoot)) result.complete = false
      return
    }
    for (const entry of entries) {
      const child = `${path.replace(/\/$/, "")}/${entry}`
      let inspected: ReturnType<StateScanIO["inspect"]>
      try {
        inspected = io.inspect(child)
      } catch (error) {
        if (errno(error) !== "ENOENT") result.complete = false
        continue
      }
      if (inspected.kind === "directory") {
        visit(child)
        continue
      }
      if (inspected.kind !== "file") {
        result.complete = false
        continue
      }
      scanned += inspected.size
      if (scanned > MAX_SCAN_BYTES) {
        result.complete = false
        continue
      }
      try {
        const exposed = scanContent(io, child, inspected.size)
        result.filesRead++
        result.files.push(child)
        if (exposed) result.exposed = true
      } catch (error) {
        if (errno(error) !== "ENOENT") result.complete = false
      }
    }
  }
  visit(root, true)
  if (result.filesRead === 0) result.complete = false
  return result
}

export interface ProcessScanIO {
  processIDs(): string[]
  processUID(pid: string): number
  environment(pid: string): Uint8Array
  commandLine(pid: string): Uint8Array
}

export interface ProcessScanResult {
  exposed: boolean
  complete: boolean
  environmentsRead: number
  commandLinesRead: number
  ownEnvironmentRead: boolean
  ownCommandLineExcluded: boolean
}

/**
 * Scan every visible same-UID environment plus peer process command lines.
 * The probe's own command line is excluded: it runs as `bun -e <source>` and
 * therefore contains the probe's marker-prefix constant by construction.
 * Tolerate ENOENT only after confirming the PID vanished.
 */
export function scanSameUIDEnvironments(ownPID: string, uid: number, io: ProcessScanIO): ProcessScanResult {
  const result: ProcessScanResult = {
    exposed: false,
    complete: true,
    environmentsRead: 0,
    commandLinesRead: 0,
    ownEnvironmentRead: false,
    ownCommandLineExcluded: false,
  }
  let pids: string[]
  try {
    pids = io.processIDs()
  } catch {
    result.complete = false
    return result
  }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue
    let processUID: number
    try {
      processUID = io.processUID(pid)
    } catch (error) {
      if (errno(error) === "ENOENT") {
        try {
          io.processUID(pid)
          result.complete = false
        } catch (confirmError) {
          if (errno(confirmError) !== "ENOENT") result.complete = false
        }
      } else {
        result.complete = false
      }
      continue
    }
    if (processUID !== uid) continue
    try {
      const env = io.environment(pid)
      result.environmentsRead++
      if (pid === ownPID) {
        result.ownEnvironmentRead = true
        result.ownCommandLineExcluded = true
        if (Buffer.from(env).includes(MARKER)) result.exposed = true
        continue
      }
      const cmdline = io.commandLine(pid)
      result.commandLinesRead++
      if (Buffer.from(env).includes(MARKER) || Buffer.from(cmdline).includes(MARKER)) result.exposed = true
    } catch (error) {
      if (errno(error) !== "ENOENT") {
        result.complete = false
        continue
      }
      // ENOENT is a benign race only if the PID has actually disappeared.
      try {
        io.processUID(pid)
        result.complete = false
      } catch (confirmError) {
        if (errno(confirmError) !== "ENOENT") result.complete = false
      }
    }
  }
  if (!result.ownEnvironmentRead || !result.ownCommandLineExcluded || result.environmentsRead === 0) result.complete = false
  return result
}
