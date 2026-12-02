import { describe, expect, test } from "bun:test";
import { createSecretRequestHost } from "./host.ts";
import type { SecretTunnel, TunnelRoute } from "./tunnel.ts";

interface TunnelCall {
  added: number[];
  removed: string[];
}

function fakeTunnel(calls: TunnelCall): SecretTunnel {
  let count = 0;
  return {
    async add(port): Promise<TunnelRoute> {
      count += 1;
      calls.added.push(port);
      return { name: `route-${count}`, url: "https://secret.example.test" };
    },
    async remove(name) {
      calls.removed.push(name);
    },
  };
}

function memoryVault() {
  const values = new Map<string, string>();
  const writes: Array<{ workspaceId: string; key: string; value: string }> = [];
  return {
    values,
    writes,
    async setSecret(workspaceId: string, key: string, value: string) {
      writes.push({ workspaceId, key, value });
      values.set(key, value);
    },
    async getSecret(_workspaceId: string, key: string) {
      return values.get(key) ?? null;
    },
  };
}

function tokenFrom(html: string): string {
  const token = /name="token" value="([0-9a-f]+)"/.exec(html)?.[1];
  if (!token) throw new Error("form token missing");
  return token;
}

function first(values: number[]): number {
  const value = values[0];
  if (value === undefined) throw new Error("no tunnel route was added");
  return value;
}

function submission(input: {
  base: string;
  path: string;
  token: string;
  value: string;
  extra?: Record<string, string>;
}): Request {
  return new Request(`${input.base}${input.path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: input.token, value: input.value, ...input.extra }).toString(),
  });
}

describe("secret request host", () => {
  test("publishes a page, stores the submission and removes the route", async () => {
    const calls: TunnelCall = { added: [], removed: [] };
    const vault = memoryVault();
    const host = createSecretRequestHost({ vault, workspaceId: "local", tunnel: fakeTunnel(calls) });
    const pending = await host.request({ key: "github.token", label: "GitHub token", hint: "Settings → Tokens" });
    expect(pending.url.startsWith("https://secret.example.test/secret/")).toBe(true);
    expect(calls.added).toHaveLength(1);
    const path = new URL(pending.url).pathname;
    const page = await fetch(`http://127.0.0.1:${calls.added[0]}${path}`);
    expect(page.status).toBe(200);
    const token = tokenFrom(await page.text());
    const submitted = await fetch(submission({ base: `http://127.0.0.1:${first(calls.added)}`, path, token, value: "ghp_value_123" }));
    expect(submitted.status).toBe(200);
    const state = await host.status({ requestID: pending.requestID, waitSeconds: 1 });
    expect(state.status).toBe("received");
    expect(state.key).toBe("github.token");
    expect(vault.writes).toEqual([{ workspaceId: "local", key: "github.token", value: "ghp_value_123" }]);
    expect((await host.status({ requestID: pending.requestID })).status).toBe("received");
    await Bun.sleep(1_800);
    expect(calls.removed).toEqual(["route-1"]);
    await host.close();
  });

  test("reports cancellation and unknown requests", async () => {
    const calls: TunnelCall = { added: [], removed: [] };
    const vault = memoryVault();
    const host = createSecretRequestHost({ vault, workspaceId: "local", tunnel: fakeTunnel(calls) });
    const pending = await host.request({ key: "api.key", label: "API key" });
    const port = first(calls.added);
    const path = new URL(pending.url).pathname;
    const page = await fetch(`http://127.0.0.1:${port}${path}`);
    const token = tokenFrom(await page.text());
    const cancelled = await fetch(submission({ base: `http://127.0.0.1:${port}`, path, token, value: "", extra: { action: "cancel" } }));
    expect(cancelled.status).toBe(200);
    expect((await host.status({ requestID: pending.requestID, waitSeconds: 1 })).status).toBe("cancelled");
    expect(vault.writes).toHaveLength(0);
    expect((await host.status({ requestID: "unknown" })).status).toBe("unknown");
    await host.close();
  });

  test("refuses to publish without a tunnel unless loopback is allowed", async () => {
    const vault = memoryVault();
    const host = createSecretRequestHost({ vault, workspaceId: "local" });
    await expect(host.request({ key: "api.key", label: "API key" })).rejects.toThrow("OpenTunnel is not available");
    await host.close();

    const loopback = createSecretRequestHost({ vault, workspaceId: "local", allowLoopback: true });
    const pending = await loopback.request({ key: "api.key", label: "API key" });
    expect(pending.url.startsWith("http://127.0.0.1:")).toBe(true);
    await loopback.close();
  });

  test("bounds active requests and validates keys", async () => {
    const calls: TunnelCall = { added: [], removed: [] };
    const host = createSecretRequestHost({ vault: memoryVault(), workspaceId: "local", tunnel: fakeTunnel(calls) });
    for (let index = 0; index < 4; index++) await host.request({ key: `key.${index}`, label: "Key" });
    await expect(host.request({ key: "key.4", label: "Key" })).rejects.toThrow("Too many secret requests");
    await expect(host.request({ key: "bad key", label: "Key" })).rejects.toThrow("Secret key must start");
    await host.close();
  });
});
