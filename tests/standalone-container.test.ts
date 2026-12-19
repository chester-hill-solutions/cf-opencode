import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dir, "../deploy/standalone/container")
const read = (name: string) => readFileSync(join(root, name), "utf8")

test("container profile pins the Bun 1.4.5 base and builds the reviewed standalone fixture", () => {
  const dockerfile = read("Dockerfile")
  const harness = readFileSync(join(import.meta.dir, "../Dockerfile"), "utf8")
  const base = harness.match(/FROM(?: --platform=\S+)? (oven\/bun:1\.4\.5-slim@sha256:[0-9a-f]{64})/)?.[1]
  expect(base).toBeDefined()
  const pins = [...dockerfile.matchAll(/FROM (oven\/bun:1\.4\.5-slim@sha256:[0-9a-f]{64})/g)].map(match => match[1])
  expect(pins).toHaveLength(2)
  expect(pins.every(pin => pin === base)).toBe(true)
  expect(dockerfile).toContain("ARG SOURCE_REVISION=1c5770439b7ccf3ae9e2c1ddc411942100b8b36a")
  expect(dockerfile).toContain("git -C /src rev-parse HEAD")
  expect(dockerfile).toContain("bun install --frozen-lockfile --ignore-scripts")
  expect(dockerfile).toContain("scripts/standalone-install/build.ts")
  expect(dockerfile).toContain("USER 10001:10001")
  expect(dockerfile).toContain("COPY --from=builder --chown=10001:10001 /home/aboiteau/bundle /opt/aboiteau-bundle")
  expect(dockerfile).toContain("STATE_DIRECTORY=/data/aboiteau/state")
  expect(dockerfile).toContain("ABOITEAU_FIXTURE_BINDING=1")
  expect(dockerfile).toContain('ENTRYPOINT ["/usr/local/bin/aboiteau-entrypoint"]')
  expect(dockerfile).not.toMatch(/ENV\s+[^\n]*(TOKEN|SECRET|PASSWORD)/i)
})

test("container entrypoint installs on the volume, generates an ephemeral owner-only profile and execs PID 1 unprivileged", () => {
  const entrypoint = read("entrypoint.sh")
  expect(entrypoint).toContain('APP_UID=10001')
  expect(entrypoint).toContain('APP_GID=10001')
  expect(entrypoint).toContain('DATA_ROOT=/data')
  expect(entrypoint).toContain('umask 077')
  expect(entrypoint).toContain('chown "$APP_UID:$APP_GID" "$DATA_ROOT"')
  expect(entrypoint).toContain('chmod 0700 "$DATA_ROOT"')
  expect(entrypoint).toContain('run_as_app "$BIN" install "$INSTALL_ROOT" "$BUNDLE"')
  expect(entrypoint).toContain("head -c 32 /dev/urandom")
  expect(entrypoint).toContain('chmod 0600 "$tmp"')
  expect(entrypoint).toContain('if [ -L "$PROFILE" ]')
  expect(entrypoint).toContain('export STATE_DIRECTORY="$STATE_DIR"')
  expect(entrypoint).toContain("export ABOITEAU_FIXTURE_BINDING=1")
  expect(entrypoint).toContain('exec setpriv --reuid="$APP_UID" --regid="$APP_GID" --clear-groups -- "$INSTALL_ROOT/current/bin/aboiteau"')
  expect(entrypoint).not.toMatch(/echo[^\n]*(\$developer|\$reader|\$PROFILE|\$tmp|fixture-binding)/i)
  expect(entrypoint).not.toMatch(/printf[^\n]*(developer|reader)[^\n]*>&[12]/)
})

test("container probe stays on loopback and emits only sanitized checks without credentials", () => {
  const probe = read("probe.ts")
  expect(probe).toContain('const AUTHORITY = "127.0.0.1:8787"')
  expect(probe).toContain('const LISTENER = "0100007F:2253"')
  expect(probe).toContain('const APP_UID = 10001')
  expect(probe).toContain('const APP_GID = 10001')
  expect(probe).toContain('writeFile(REFERENCE, JSON.stringify({ turnID, inode: platform.databaseInode })')
  expect(probe).not.toMatch(/console\.(?:log|error)\([^\n]*(?:Token|profile\b)/)
  expect(probe).not.toMatch(/developerToken\s*[:=]\s*["'][A-Za-z0-9_-]{32,}/)
  expect(probe).not.toMatch(/readerToken\s*[:=]\s*["'][A-Za-z0-9_-]{32,}/)
})
