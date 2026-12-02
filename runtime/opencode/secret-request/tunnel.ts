/**
 * Publishing a short-lived local page through OpenTunnel.
 *
 * OpenTunnel terminates TLS on this machine and forwards to a loopback port,
 * so the intake page can be a plain local server and the visitor still gets a
 * real certificate. One route is added per request and removed when the request
 * settles; the route name is random because it is the only capability in the
 * public URL.
 */

import { readCappedText } from "./streams.ts";

export interface TunnelRoute {
  /** Route name used to remove it again. */
  name: string;
  /** Public base URL, without a trailing slash. */
  url: string;
}

export interface SecretTunnel {
  add(port: number): Promise<TunnelRoute>;
  remove(name: string): Promise<void>;
}

interface CommandOutput {
  code: number;
  stdout: string;
  stderr: string;
}

const URL_PATTERN = /https:\/\/[A-Za-z0-9.-]+/;
const OUTPUT_LIMIT = 64 * 1024;
const ESCAPE = String.fromCharCode(27);

function clean(text: string): string {
  return text.replace(new RegExp(`${ESCAPE}\\[[0-9;]*m`, "g"), "").trim().slice(0, 600);
}

async function reachable(url: string, deadline: number): Promise<boolean> {
  try {
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5_000) });
    await response.body?.cancel();
    if (response.status < 500) return true;
  } catch {
    // The route can reset while the bridge applies it; retry until the deadline.
  }
  if (Date.now() >= deadline) return false;
  await Bun.sleep(1_000);
  return reachable(url, deadline);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function run(argv: string[], timeoutMs: number): Promise<CommandOutput> {
  const process = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const collected = Promise.all([
    process.exited,
    readCappedText(process.stdout, OUTPUT_LIMIT),
    readCappedText(process.stderr, OUTPUT_LIMIT),
  ]).then(([code, stdout, stderr]) => ({ code, stdout: stdout.text, stderr: stderr.text }));
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      process.kill("SIGKILL");
      reject(new Error(`Command timed out: ${argv[0]}`));
    }, timeoutMs);
    (timeout as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([collected, deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

/**
 * A tunnel runner backed by the `opentunnel` CLI, or undefined when the CLI is
 * not installed. Callers decide whether a loopback-only fallback is acceptable.
 */
export interface SecretTunnelOptions {
  /** Wait for the public route to answer before returning. Zero disables the probe. */
  probeMs?: number;
}

export function openSecretTunnel(
  env: NodeJS.ProcessEnv = process.env,
  options: SecretTunnelOptions = {},
): SecretTunnel | undefined {
  if (env.SECRET_INTAKE_TUNNEL === "none") return undefined;
  const binary = env.OPENTUNNEL_BIN || Bun.which("opentunnel");
  if (!binary) return undefined;
  return {
    async add(port) {
      const name = `secret-${hex(crypto.getRandomValues(new Uint8Array(8)))}`;
      const result = await run([binary, "route", "add", `127.0.0.1:${port}`, "--name", name], 120_000);
      const match = URL_PATTERN.exec(result.stdout) ?? URL_PATTERN.exec(result.stderr);
      if (result.code !== 0 || !match) {
        throw new Error(`OpenTunnel could not publish the page. ${clean(result.stderr || result.stdout) || "No detail."}`);
      }
      const url = match[0];
      const probeMs = options.probeMs ?? 20_000;
      if (probeMs > 0) await reachable(`${url}/`, Date.now() + probeMs);
      return { name, url };
    },
    async remove(name) {
      await run([binary, "route", "remove", name], 20_000).catch(() => undefined);
    },
  };
}
