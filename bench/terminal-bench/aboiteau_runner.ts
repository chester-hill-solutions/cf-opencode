#!/usr/bin/env bun
/**
 * Drive one local Aboiteau container turn for a Terminal-Bench task.
 *
 * This is a benchmark adapter around the real Aboiteau container runtime:
 * control server, Stow workspace, OpenCode v2 runtime, startup brief plugin and
 * product permission policy. The Worker/Durable Object admission layer is
 * replaced by this local driver; it passes the same startup metadata shape and
 * keeps credentials in the container process, not the workspace.
 */
import { OpenCode } from "@opencode/client";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

function arg(name: string, fallback?: string): string {
  const index = process.argv.indexOf("--" + name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (value !== undefined) return value;
  if (fallback !== undefined) return fallback;
  throw new Error("missing --" + name);
}

const workspaceIn = resolve(arg("workspace-in"));
const workspaceOut = resolve(arg("workspace-out"));
const instructionFile = resolve(arg("instruction-file"));
const model = arg("model", "subq/subq-savant-1.4");
const timeoutMs = Number(arg("timeout-ms", "840000"));
const image = process.env.ABOITEAU_IMAGE ?? "aboiteau:bench-app-mount";
const dockerBin = process.env.DOCKER ?? "docker";
const apiKey = process.env.MODEL_API_KEY ?? process.env.OPENROUTER_API_KEY ?? process.env.SUBQ_API_KEY;
if (!apiKey) throw new Error("MODEL_API_KEY, OPENROUTER_API_KEY or SUBQ_API_KEY is required");
const separator = model.indexOf("/");
const provider = separator > 0 ? model.slice(0, separator) : "subq";
const modelId = separator > 0 ? model.slice(separator + 1) : model;
const modelBaseUrl = process.env.MODEL_API_BASE_URL ?? (provider === "openrouter" ? "https://openrouter.ai/api/v1" : provider === "opencode" ? "https://opencode.ai/inference/openai/v1" : "https://api.subq.ai/v1");
const instruction = await Bun.file(instructionFile).text();
const containerName = arg("container-name", "aboiteau-harbor-" + crypto.randomUUID().slice(0, 12));
const controlToken = "bench-" + crypto.randomUUID();
let started = false;

async function runDocker(args: string[], input?: string): Promise<string> {
  const proc = Bun.spawn([dockerBin, ...args], {
    stdin: input === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (input !== undefined && proc.stdin) {
    proc.stdin.write(input);
    await proc.stdin.end();
  }
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error("docker " + args.slice(0, 2).join(" ") + " failed: " + stderr.trim().slice(-500));
  }
  return stdout.trim();
}

async function waitForHttp(url: string, attempts = 100): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {
      // Probe again until the control server answers or attempts run out.
    }
    await Bun.sleep(300);
  }
  throw new Error("control server did not become ready");
}

async function control(path: string, init?: RequestInit): Promise<Response> {
  return fetch(baseUrl + path, {
    ...init,
    headers: { authorization: "Bearer " + controlToken, ...(init?.headers ?? {}) },
    signal: init?.signal ?? AbortSignal.timeout(120000),
  });
}

const configScript = `
const fs = await import("node:fs");
const input = JSON.parse(await Bun.stdin.text());
const file = "/var/lib/aboiteau/state/config/opencode/opencode.json";
const config = JSON.parse(fs.readFileSync(file, "utf8"));
config.model = input.model;
config.providers = {
  ...(config.providers ?? {}),
  [input.provider]: {
    name: input.provider,
    package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL: input.baseUrl, apiKey: input.key },
    models: {
      [input.modelId]: {
        name: input.modelId,
        limit: { context: 131072, output: 16384 },
      },
    },
  },
};
const permissions = Array.isArray(config.permissions) ? config.permissions : [];
if (!permissions.some((rule) => rule.action === "read" && rule.resource === "/app/**")) {
  const firstDeny = permissions.findIndex((rule) => rule.effect === "deny");
  const extra = [
    { action: "read", resource: "/app/**", effect: "allow" },
    { action: "edit", resource: "/app/**", effect: "allow" },
  ];
  permissions.splice(firstDeny < 0 ? permissions.length : firstDeny, 0, ...extra);
}
config.permissions = permissions;
fs.writeFileSync(file, JSON.stringify(config, null, 2));
fs.chownSync(file, 1001, 1001);
fs.chmodSync(file, 0o660);
`;

let baseUrl = "";
try {
  await runDocker([
    "run", "-d", "--name", containerName,
    "-e", "CONTROL_TOKEN=" + controlToken,
    "-p", "127.0.0.1::4001",
    image,
  ]);
  started = true;
  const portInfo = await runDocker(["port", containerName, "4001/tcp"]);
  const match = /:(\d+)\s*$/.exec(portInfo.split("\n")[0] ?? "");
  const port = match?.[1];
  if (!port) throw new Error("could not read mapped control port from " + portInfo);
  baseUrl = "http://127.0.0.1:" + port;
  await waitForHttp(baseUrl + "/health");

  const configured = await control("/configure", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, permissions: { allow: ["*"] } }),
  });
  if (!configured.ok) throw new Error("configure failed: " + (await configured.text()).slice(0, 300));

  await runDocker(
    ["exec", "-i", containerName, "bun", "-e", configScript],
    JSON.stringify({ model, key: apiKey, provider, modelId, baseUrl: modelBaseUrl }),
  );

  const startedResponse = await control("/start", { method: "POST", signal: AbortSignal.timeout(120000) });
  if (!startedResponse.ok) throw new Error("start failed: " + (await startedResponse.text()).slice(0, 300));

  await runDocker(["cp", workspaceIn + "/.", containerName + ":/workspace/"]);
  await runDocker(["exec", containerName, "sh", "-lc", "chown -R 1001:1001 /workspace"]);
  await runDocker(["exec", containerName, "sh", "-lc", "rmdir /app 2>/dev/null || true; ln -sfn /workspace /app"]);

  const controlFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = baseUrl.replace(/^http:\/\//, "");
    url.pathname = "/opencode" + url.pathname;
    const headers = new Headers(request.headers);
    headers.set("authorization", "Bearer " + controlToken);
    return fetch(url.toString(), {
      method: request.method,
      headers,
      body: request.body,
      signal: request.signal ?? AbortSignal.timeout(120000),
    });
  };
  const client = OpenCode.make({ baseUrl: "http://container", fetch: controlFetch });
  const session = await client.session.create({ location: { directory: "/workspace" }, title: "benchmark" });
  const turnStarted = Date.now();
  await client.session.prompt({
    sessionID: session.id,
    text: instruction,
    id: "msg_" + crypto.randomUUID().replaceAll("-", ""),
    delivery: "queue",
    metadata: {
      aboiteau: {
        v: 1,
        source: "http",
        repository: "unbound",
        checkpoint: "unknown",
        restored: false,
        previous: false,
        network: "on",
        budget: "capped",
        timeoutMinutes: 30,
      },
    },
  });
  let outcome = "running";
  let contextMessages: unknown[] = [];
  while (Date.now() - turnStarted < timeoutMs) {
    await Bun.sleep(2000);
    const context = await client.session.context({ sessionID: session.id });
    contextMessages = context as unknown[];
    const idle = (context as Array<{ type?: string; outcome?: string }>).find((message) => message.type === "idle");
    if (idle) {
      outcome = idle.outcome ?? "idle";
      break;
    }
  }
  if (outcome === "running") {
    await client.session.interrupt({ sessionID: session.id }).catch(() => {});
    throw new Error("Aboiteau turn timed out after " + timeoutMs + " ms");
  }
  const durationMs = Date.now() - turnStarted;
  const stats = await client.experimental.session.stats({ sessionID: session.id }).catch((error) => ({ error: String(error) }));

  await rm(workspaceOut, { recursive: true, force: true });
  await mkdir(workspaceOut, { recursive: true });
  await runDocker(["cp", containerName + ":/workspace/.", workspaceOut + "/"]);
  await rm(join(workspaceOut, ".stow"), { recursive: true, force: true });

  console.log(JSON.stringify({
    ok: true,
    adapter: "aboiteau-local-control",
    containerImage: image,
    model,
    sessionID: session.id,
    outcome,
    durationMs,
    stats,
    messageCount: contextMessages.length,
  }));
} finally {
  if (started) {
    await runDocker(["rm", "-f", containerName]).catch(() => {});
  }
}
