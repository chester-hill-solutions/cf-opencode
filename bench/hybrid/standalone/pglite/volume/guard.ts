import { existsSync, lstatSync, readdirSync, readFileSync, statfsSync } from "node:fs"

const denied = "Refusing to run outside the isolated, capped Docker fixture."

function requireMount(mounts: string[][], path: string, mib: number) {
  const mount = mounts.find(row => row[4] === path)
  // A fresh, private tmpfs root with no shared peers, aliases or nested mounts.
  if (!mount || mount[3] !== "/" || mount[6] !== "-" || mount[7] !== "tmpfs") throw new Error(denied)
  if (mounts.some(row => row !== mount && (row[2] === mount[2] || row[4].startsWith(path + "/")))) {
    throw new Error(denied)
  }
  const fs = statfsSync(path)
  if (fs.type !== 0x01021994 || fs.blocks * fs.bsize !== mib * 1024 * 1024) throw new Error(denied)
}

function restrictedProcess() {
  if (process.platform !== "linux" || process.getuid?.() !== 1000 || process.getgid?.() !== 1000) return false
  if (process.cwd() !== "/tmp" || import.meta.dir !== "/tmp" || !existsSync("/.dockerenv")) return false
  const status = readFileSync("/proc/self/status", "utf8")
  return /^CapEff:\s*0+$/m.test(status) && /^NoNewPrivs:\s*1$/m.test(status)
}

export function guard() {
  if (!restrictedProcess()) throw new Error(denied)
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n").map(line => line.split(" "))
  if (!mounts.some(row => row[4] === "/" && row[5].split(",").includes("ro"))) throw new Error(denied)
  requireMount(mounts, "/case", 128)
  requireMount(mounts, "/tmp", 112)
  if (readdirSync("/sys/class/net").some(name => name !== "lo")) throw new Error(denied)
  const pkg = JSON.parse(readFileSync("/tmp/node_modules/@electric-sql/pglite/package.json", "utf8"))
  if (pkg.version !== "0.6.3" || Bun.version !== "1.4.5") throw new Error("Unexpected dependency version")
}

export function childRoot(read: boolean) {
  guard()
  const root = process.env.PROBE_DIR
  if (!root || !/^\/case\/probe-[A-Za-z0-9]+$/.test(root) || readdirSync("/case").length !== 1) throw new Error(denied)
  const info = lstatSync(root)
  if (!info.isDirectory() || info.uid !== 1000 || (info.mode & 0o777) !== 0o700) throw new Error(denied)
  if (readdirSync(root).join() !== (read ? "db" : "")) throw new Error(denied)
  return root
}
