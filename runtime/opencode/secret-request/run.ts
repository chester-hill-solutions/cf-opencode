/**
 * Running one command with stored secrets in its environment.
 *
 * The command's output is redacted before it reaches the agent, so a program
 * that prints its environment cannot turn a vault value into chat history. The
 * environment is built from the requested keys only and never returned.
 */

import type { SecretReader } from "@chester-hill-solutions/vault/core";
import { readCappedText } from "./streams.ts";

export interface SecretEnvironment {
  /** Environment variable the command reads. */
  name: string;
  /** Vault key holding the value. */
  key: string;
}

export interface SecretCommandInput {
  command: string;
  environment: readonly SecretEnvironment[];
  timeoutSeconds?: number;
}

export interface SecretCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  redacted: string[];
  timedOut: boolean;
  truncated: boolean;
}

const NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const OUTPUT_LIMIT = 64 * 1024;
const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 600;

function redact(text: string, secrets: ReadonlyArray<[string, string]>, seen: Set<string>): string {
  let value = text;
  for (const [name, secret] of secrets) {
    if (!value.includes(secret)) continue;
    seen.add(name);
    value = value.split(secret).join(`[secret:${name}]`);
  }
  return value;
}

function validate(input: SecretCommandInput): void {
  if (!input.command.trim()) throw new Error("A command is required.");
  if (input.environment.length === 0) throw new Error("List at least one secret to inject.");
  if (input.environment.length > 20) throw new Error("At most 20 secrets can be injected into one command.");
  for (const item of input.environment) {
    if (!NAME_PATTERN.test(item.name)) {
      throw new Error(`Environment name ${JSON.stringify(item.name)} must be upper-case letters, digits and underscores.`);
    }
  }
}

async function resolveSecrets(
  vault: Pick<SecretReader, "getSecret">,
  workspaceId: string,
  environment: readonly SecretEnvironment[],
): Promise<Array<[string, string]>> {
  const values = await Promise.all(environment.map(async (item) => ({
    name: item.name,
    key: item.key,
    value: await vault.getSecret(workspaceId, item.key),
  })));
  const missing = values.filter((item) => item.value === null).map((item) => item.key);
  if (missing.length > 0) throw new Error(`No stored secret for ${missing.join(", ")}. Request it first.`);
  const entries: Array<[string, string]> = [];
  for (const item of values) if (item.value !== null) entries.push([item.name, item.value]);
  return entries;
}

export async function runWithSecrets(
  vault: Pick<SecretReader, "getSecret">,
  workspaceId: string,
  cwd: string,
  input: SecretCommandInput,
): Promise<SecretCommandResult> {
  validate(input);
  const entries = await resolveSecrets(vault, workspaceId, input.environment);
  const timeoutSeconds = clampTimeout(input.timeoutSeconds);
  const base = {
    cwd,
    env: { ...baseEnvironment(cwd), ...Object.fromEntries(entries) },
    stdin: "ignore" as const,
    stdout: "pipe" as const,
    stderr: "pipe" as const,
  };
  // A detached child is its own process-group leader. Kill the group on
  // timeout and again when the shell exits, so a background grandchild cannot
  // keep the secret in its environment or hold the output pipes open.
  const child = Bun.spawn(["/bin/sh", "-c", input.command], Object.assign(base, {
    detached: process.platform !== "win32",
  }));
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    killGroup(child.pid);
  }, timeoutSeconds * 1_000);
  (deadline as { unref?: () => void }).unref?.();
  const exited = child.exited.then((code) => {
    killGroup(child.pid);
    return code;
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    exited,
    readCappedText(child.stdout, OUTPUT_LIMIT),
    readCappedText(child.stderr, OUTPUT_LIMIT),
  ]).finally(() => clearTimeout(deadline));
  const seen = new Set<string>();
  return {
    exitCode: exitCode ?? -1,
    stdout: redact(stdout.text, entries, seen),
    stderr: redact(stderr.text, entries, seen),
    redacted: Array.from(seen),
    timedOut,
    truncated: stdout.truncated || stderr.truncated,
  };
}

/** A command gets the basics it needs, not the host's credential environment. */
function baseEnvironment(cwd: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? cwd,
    TMPDIR: process.env.TMPDIR ?? "/tmp",
  };
  if (process.env.LANG) env.LANG = process.env.LANG;
  return env;
}

function killGroup(pid: number): void {
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // Fall through to the single process if the group is already gone.
    }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // The command exited between the timeout and the signal.
  }
}

function clampTimeout(value: number | undefined): number {
  return Math.min(Math.max(value ?? DEFAULT_TIMEOUT_SECONDS, 1), MAX_TIMEOUT_SECONDS);
}
