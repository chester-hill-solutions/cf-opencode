import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSecretTunnel } from "./tunnel.ts";

const directories: string[] = [];

async function fakeBinary(body: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "opentunnel-"));
  directories.push(directory);
  const binary = join(directory, "opentunnel");
  await writeFile(binary, body);
  await chmod(binary, 0o700);
  return binary;
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a tunnel");
  return value;
}

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("opentunnel runner", () => {
  test("parses the public URL from the CLI output", async () => {
    const binary = await fakeBinary([
      "#!/bin/sh",
      'if [ "$1" = "route" ] && [ "$2" = "add" ]; then',
      '  echo "Added route $5 -> 127.0.0.1:1234"',
      '  echo "https://secret-abc.opentunnel.xyz"',
      "fi",
      "exit 0",
      "",
    ].join("\n"));
    const tunnel = required(openSecretTunnel({ OPENTUNNEL_BIN: binary }, { probeMs: 0 }));
    const route = await tunnel.add(1234);
    expect(route.url).toBe("https://secret-abc.opentunnel.xyz");
    expect(route.name.startsWith("secret-")).toBe(true);
    await tunnel.remove(route.name);
  });

  test("reports a failed route without leaking the command line", async () => {
    const binary = await fakeBinary("#!/bin/sh\necho 'proxy refused' >&2\nexit 1\n");
    const tunnel = required(openSecretTunnel({ OPENTUNNEL_BIN: binary }, { probeMs: 0 }));
    await expect(tunnel.add(1234)).rejects.toThrow("OpenTunnel could not publish the page. proxy refused");
  });

  test("is absent when disabled", () => {
    expect(openSecretTunnel({ SECRET_INTAKE_TUNNEL: "none" })).toBeUndefined();
  });
});
