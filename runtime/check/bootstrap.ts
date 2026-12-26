import { mkdir, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { workspaceCheckStdin, verifyWorkspaceCheckSnapshot, WORKSPACE_CHECK_SNAPSHOT_LIMITS } from "../../src/workspace-check-snapshot"
import { isWorkspaceOfflineSetup } from "../../src/workspace-offline-setup"
import { installOfflineFixture, type OfflineSetupOptions } from "./offline-setup"

// No service/collector code executes here. This root-read-only bootstrap stages
// authenticated bytes and directly launches the operator's explicit argv.
async function readInput(): Promise<unknown> {
  const bytes = new Uint8Array(WORKSPACE_CHECK_SNAPSHOT_LIMITS.wireBytes + 16 * 1024)
  let size = 0
  for await (const chunk of Bun.stdin.stream()) {
    if (size + chunk.byteLength > bytes.byteLength) throw new Error("input bound")
    bytes.set(chunk, size)
    size += chunk.byteLength
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)))
}

function optionalStdin(record: Record<string, unknown>) {
  const keys = Object.keys(record).sort().join(",")
  if (keys === "argv,snapshot") return undefined
  const value = record.stdinPath
  if (keys !== "argv,snapshot,stdinPath") throw new Error("input")
  if (typeof value !== "string" || !value) throw new Error("stdin")
  return value
}

function parseBootstrapInput(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("input")
  const record = input as Record<string, unknown>
  const stdinPath = optionalStdin(record)
  if (!Array.isArray(record.argv) || record.argv.length > 64) throw new Error("input")
  let argvBytes = 0
  const argv = record.argv.map(arg => {
    if (typeof arg !== "string" || arg.length > 2048 || /[\u0000-\u001f\u007f]/.test(arg)) throw new Error("argv")
    argvBytes += Buffer.byteLength(arg)
    return arg
  })
  if (!argv[0] || argv[0].startsWith("-") || argvBytes > 8192) throw new Error("argv")
  return { argv, snapshot: record.snapshot, stdinPath }
}

export async function stageWorkspace(workspace: string, value: unknown) {
  return (await stageCommand(workspace, parseBootstrapInput(value))).argv
}

async function stageCommand(workspace: string, input: ReturnType<typeof parseBootstrapInput>) {
  // The checker stages links itself, so it is one of the few consumers that may accept them.
  const snapshot = await verifyWorkspaceCheckSnapshot(input.snapshot, { regularFilesOnly: false })
  for (const file of snapshot.files) {
    const target = join(workspace, file.path)
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await writeFile(target, Buffer.from(file.contentBase64, "base64"), { flag: "wx", mode: file.mode === "100755" ? 0o755 : 0o644 })
  }
  // Create every link parent before placing any links in the workspace.
  for (const link of snapshot.symlinks) await mkdir(dirname(join(workspace, link.path)), { recursive: true, mode: 0o700 })
  for (const link of snapshot.symlinks) await symlink(link.target, join(workspace, link.path))
  const stdin = input.stdinPath ? new Blob([workspaceCheckStdin(snapshot, input.stdinPath)]) : "ignore" as const
  return { argv: input.argv, stdin }
}

/** Dispatch the one exact setup sentinel or preserve ordinary explicit argv execution. */
export async function executeBootstrap(value: unknown, workspace = "/workspace", setupOptions: OfflineSetupOptions = {}): Promise<number> {
  const input = parseBootstrapInput(value)
  if (isWorkspaceOfflineSetup(input.argv)) {
    if (input.stdinPath) return 125
    try {
      const snapshot = await verifyWorkspaceCheckSnapshot(input.snapshot, { regularFilesOnly: false })
      const installed = await installOfflineFixture(snapshot, workspace, setupOptions)
      return installed ? 0 : 125
    } catch {
      return 125
    }
  }
  const { argv, stdin } = await stageCommand(workspace, input)
  // Release the staged snapshot heap before starting the bounded test process.
  Bun.gc(true)
  const child = Bun.spawn(argv, { cwd: "/workspace", stdin, stdout: "inherit", stderr: "inherit", env: {
    PATH: "/usr/local/bin:/usr/bin:/bin", TMPDIR: "/tmp", BUN_OPTIONS: "", BUN_INSTALL_AUTO: "disable",
  } })
  return child.exited
}

if (import.meta.main) {
  try {
    process.exitCode = await executeBootstrap(await readInput())
  } catch {
    console.error("Checker preparation or command launch failed.")
    process.exitCode = 125
  }
}
