/**
 * Ask a human for a secret without putting it in chat.
 *
 * The tool is deliberately split in two. `request_secret` returns a one-time
 * URL before the human acts, so the agent can show it; `secret_request_status`
 * waits for the submission and reports a receipt. `run_with_secret` is the
 * only way to use a stored value, and its output is redacted first.
 */

import { Plugin } from "@opencode/plugin";
import { Schema } from "effect";
import { createSecretRequestHost, type SecretRequestHost } from "./host.ts";
import { credentialAuditLog } from "./audit.ts";
import { openLocalVault, type LocalVault } from "./local-vault.ts";
import { runWithSecrets } from "./run.ts";
import { openSecretTunnel } from "./tunnel.ts";

const KEY = Schema.String.check(Schema.isMaxLength(128));

interface RequestInput {
  key: string;
  label: string;
  hint?: string;
  ttlSeconds?: number;
}

interface StatusInput {
  requestID: string;
  waitSeconds?: number;
}

interface RunInput {
  command: string;
  environment: ReadonlyArray<{ name: string; key: string }>;
  timeoutSeconds?: number;
}

function statusMessage(state: { requestID: string; status: string; key?: string; receivedAt?: string }): string {
  if (state.status === "received") {
    return `The secret for ${state.key ?? "the requested key"} was stored at ${state.receivedAt ?? "now"}. ` +
      `Use run_with_secret to run a command with it; never ask for the value in chat.`;
  }
  if (state.status === "pending") {
    return `The secret request ${state.requestID} is still waiting. Ask the user to open the link and submit it, then call secret_request_status again.`;
  }
  if (state.status === "cancelled") return "The user cancelled the secret request. Nothing was stored.";
  if (state.status === "expired") return "The secret link expired before a value was submitted. Start a new request if it is still needed.";
  return `No secret request is known as ${state.requestID}.`;
}

function requestTool(host: SecretRequestHost) {
  return {
    name: "request_secret",
    description:
      "Ask the user for a credential through a one-time HTTPS page. Returns a URL to show the user immediately. " +
      "Never ask for a secret in chat. After sharing the URL, call secret_request_status with the requestID.",
    options: { codemode: false },
    input: Schema.Struct({
      key: KEY,
      label: Schema.String.check(Schema.isMaxLength(200)),
      hint: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
      ttlSeconds: Schema.optionalKey(Schema.Number),
    }),
    output: Schema.Struct({
      requestID: Schema.String,
      url: Schema.String,
      expiresAt: Schema.String,
      key: Schema.String,
      message: Schema.String,
    }),
    execute: async (input: RequestInput) => {
      const pending = await host.request({
        key: input.key,
        label: input.label,
        ...(input.hint ? { hint: input.hint } : {}),
        ...(input.ttlSeconds ? { ttlSeconds: input.ttlSeconds } : {}),
      });
      const message =
        `Ask the user to open ${pending.url} and enter ${pending.key}. The link is single-use and expires at ${pending.expiresAt}. ` +
        `Do not ask for the value in chat. After they submit, call secret_request_status with ${pending.requestID}.`;
      return {
        output: { requestID: pending.requestID, url: pending.url, expiresAt: pending.expiresAt, key: pending.key, message },
        content: message,
      };
    },
  };
}

function statusTool(host: SecretRequestHost) {
  return {
    name: "secret_request_status",
    description:
      "Check a secret request started by request_secret. Waits briefly for the user to submit and returns a receipt. " +
      "Returns only the key name, never the value.",
    options: { codemode: false },
    input: Schema.Struct({
      requestID: Schema.String.check(Schema.isMaxLength(128)),
      waitSeconds: Schema.optionalKey(Schema.Number),
    }),
    output: Schema.Struct({
      requestID: Schema.String,
      status: Schema.String,
      key: Schema.optionalKey(Schema.String),
      workspaceId: Schema.optionalKey(Schema.String),
      receivedAt: Schema.optionalKey(Schema.String),
      message: Schema.String,
    }),
    execute: async (input: StatusInput) => {
      const state = await host.status({
        requestID: input.requestID,
        ...(input.waitSeconds ? { waitSeconds: input.waitSeconds } : {}),
      });
      const message = statusMessage(state);
      return { output: { ...state, message }, content: message };
    },
  };
}

function runTool(local: LocalVault, directory: string) {
  return {
    name: "run_with_secret",
    description:
      "Run one shell command with stored secrets in its environment. Output is redacted before you see it. " +
      "Use this instead of reading a secret, echoing it, or asking the user to paste it.",
    options: { codemode: false },
    input: Schema.Struct({
      command: Schema.String.check(Schema.isMaxLength(8_000)),
      environment: Schema.Array(
        Schema.Struct({ name: Schema.String.check(Schema.isMaxLength(64)), key: KEY }),
      ),
      timeoutSeconds: Schema.optionalKey(Schema.Number),
    }),
    output: Schema.Struct({
      exitCode: Schema.Number,
      stdout: Schema.String,
      stderr: Schema.String,
      redacted: Schema.Array(Schema.String),
      timedOut: Schema.Boolean,
      truncated: Schema.Boolean,
      message: Schema.String,
    }),
    execute: async (input: RunInput) => {
      const result = await runWithSecrets(local.vault, local.workspaceId, directory, {
        command: input.command,
        environment: input.environment,
        ...(input.timeoutSeconds ? { timeoutSeconds: input.timeoutSeconds } : {}),
      });
      const summary = [
        `exit ${result.exitCode}${result.timedOut ? " (timed out)" : ""}${result.truncated ? " (truncated)" : ""}`,
        result.redacted.length > 0 ? `redacted: ${result.redacted.join(", ")}` : "",
        result.stdout,
        result.stderr,
      ].filter(Boolean).join("\n");
      return { output: { ...result, message: summary }, content: summary };
    },
  };
}

export default Plugin.define({
  id: "aboiteau-secret-request",
  async setup(ctx) {
    if (typeof Bun === "undefined" || process.env.SECRET_INTAKE !== "1") return;
    let local: LocalVault | undefined;
    try {
      local = openLocalVault();
    } catch (error) {
      process.stderr.write(`secret intake disabled: ${error instanceof Error ? error.message : "vault unavailable"}\n`);
      return;
    }
    if (!local) return;
    let credentialTool: typeof import("./broker.ts").credentialTool | undefined
    try {
      credentialTool = (await import("./broker.ts")).credentialTool
    } catch {
      // The catalog is optional in a minimal standalone install; the local
      // secret page still works without the broker.
    }
    const host = createSecretRequestHost({
      vault: local.vault,
      workspaceId: local.workspaceId,
      tunnel: openSecretTunnel(),
      allowLoopback: process.env.SECRET_INTAKE_LOOPBACK === "1",
      appName: process.env.SECRET_INTAKE_APP ?? "OpenCode",
      ttlSeconds: Number(process.env.SECRET_INTAKE_TTL_SECONDS ?? "600"),
    });
    await ctx.tool.transform((tools) => {
      tools.add(requestTool(host));
      tools.add(statusTool(host));
      tools.add(runTool(local, ctx.location.directory));
      if (credentialTool) tools.add(credentialTool(local, fetch, credentialAuditLog(local.directory)));
    });
    return () => host.close();
  },
});
