import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const directory = join(import.meta.dir, "../deploy/standalone")
const read = (name: string) => readFileSync(join(directory, name), "utf8")

test("controller runs the staged binary directly with private state and loopback limits", () => {
  const unit = read("aboiteau.service")
  const service = unit.split("[Service]\n")[1]?.split("\n[")[0]?.split("\n") ?? []
  expect(unit.match(/^Exec.*$/gm)).toEqual(["ExecStart=/opt/aboiteau/current/bin/aboiteau"])
  expect(unit).not.toMatch(/^(?:Environment|PassEnvironment|Wants=.*network|After=.*network)/m)
  for (const setting of [
    "User=aboiteau", "Group=aboiteau", "StateDirectory=aboiteau", "StateDirectoryMode=0700",
    "WorkingDirectory=/var/lib/aboiteau", "UMask=0077", "NoNewPrivileges=yes",
    "CapabilityBoundingSet=", "ProtectSystem=strict", "ProtectHome=yes", "IPAddressDeny=any",
    "IPAddressAllow=127.0.0.1/32", "SocketBindDeny=any", "SocketBindAllow=ipv4:tcp:8787",
  ]) {
    const key = setting.split("=")[0] + "="
    expect(service.filter(line => line.startsWith(key))).toEqual([setting])
  }
})

const claims = ["Forwarded", "X-Forwarded-For", "X-Real-IP", "CF-Connecting-IP"]

test("proxy refuses address claims and translates only the private TLS origin", () => {
  const file = read("Caddyfile")
  const beforeProxy = file.split("reverse_proxy")[0] ?? ""
  for (const header of claims) {
    const matcher = beforeProxy.split("\n").find(line => line.endsWith(` header ${header} *`))?.trim().split(" ")[0]
    expect(beforeProxy).toContain(`respond ${matcher} 403`)
    expect(file).toContain(`header_up -${header}`)
  }
  expect(beforeProxy).toContain("not header Origin https://localhost:8443")
  expect(beforeProxy).toContain("respond @foreign 403")
  expect(file).toContain("header_up Origin ^https://localhost:8443$ http://127.0.0.1:8787")
  expect(file).not.toMatch(/trusted_proxies|tls internal|header_up -Origin/)
})

test("the proxy file has one manual TLS listener, no redirect or issuance path and no trusted proxy IP", () => {
  const file = read("Caddyfile")
  expect(file.match(/reverse_proxy/g)).toHaveLength(1)
  expect(file).toContain("bind 127.0.0.1")
  expect(file).toContain("https://localhost:8443")
  expect(file).not.toMatch(/trusted_proxies|tls internal|acme|on_demand|redir|:80\b|admin\s+localhost/i)
  expect(file).toContain("output discard")
  expect(file).toContain("protocols h1 h2")
  expect(file).not.toMatch(/\bh3\b/)
})

test.skipIf(!Bun.which("caddy"))("stock Caddy adapts one manual TLS listener and one private upstream", () => {
  const result = Bun.spawnSync(["caddy", "adapt", "--config", "Caddyfile"], { cwd: directory })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const proxies: unknown[] = []
  const config = JSON.parse(result.stdout.toString(), (_, value) => {
    if (value?.handler === "reverse_proxy") proxies.push(value)
    return value
  })
  expect(config.admin.disabled).toBe(true)
  expect(Object.values(config.apps.http.servers)).toMatchObject([{
    listen: ["127.0.0.1:8443"], automatic_https: { disable: true }, protocols: ["h1", "h2"],
  }])
  expect(config.apps.tls).toMatchObject({
    disable_ocsp_stapling: true,
    certificates: { load_files: [{
      certificate: "/etc/aboiteau/tls/localhost.crt", key: "/etc/aboiteau/tls/localhost.key",
    }] },
  })
  expect(proxies).toMatchObject([{
    upstreams: [{ dial: "127.0.0.1:8787" }],
    headers: { request: {
      set: { Host: ["127.0.0.1:8787"] },
      delete: expect.arrayContaining([...claims, "X-Forwarded-Host", "X-Forwarded-Proto"]),
    } },
  }])
})
