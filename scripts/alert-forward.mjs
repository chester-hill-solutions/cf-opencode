#!/usr/bin/env node
/**
 * Forward urgent Aboiteau education-intel runs to a push channel.
 *
 * Reads the newest automation runs from the deployed harness, finds a completed
 * turn that has not been forwarded yet, and sends it when the reply is urgent
 * (`ALERT:` prefix or `urgent=<n>` with n > 0).
 *
 * Channels, first configured one wins:
 *   ALERT_SLACK_WEBHOOK     Slack incoming webhook URL
 *   ALERT_EMAIL_TO          recipient; needs SEND_EMAIL_GMAIL_USER and
 *                           SEND_EMAIL_GMAIL_APP_PASSWORD (send-email skill)
 *   macOS notification      fallback via osascript (local desktop only)
 *
 * Configuration: environment, or the same keys in cf-opencode/.dev.vars.
 * API_TOKEN is read from .dev.vars when not in the environment.
 *
 *   node scripts/alert-forward.mjs            # forward if urgent
 *   node scripts/alert-forward.mjs --dry-run  # decide, print, send nothing
 *   node scripts/alert-forward.mjs --test     # send a synthetic alert
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const STATE_FILE = path.join(ROOT, ".cache", "alert-forward.json");
const EMAIL_SCRIPT = path.join(
  process.env.HOME ?? "",
  ".config/opencode/skills/send-email/scripts/send_email.py",
);
const DRY = process.argv.includes("--dry-run");
const TEST = process.argv.includes("--test");

function devVars() {
  try {
    return Object.fromEntries(
      readFileSync(path.join(ROOT, ".dev.vars"), "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#") && line.includes("="))
        .map((line) => {
          const at = line.indexOf("=");
          return [line.slice(0, at), line.slice(at + 1).replace(/^"|"$/g, "")];
        }),
    );
  } catch {
    return {};
  }
}

const local = devVars();
const config = (key, fallback = "") => process.env[key] ?? local[key] ?? fallback;

const BASE = config("ABOITEAU_URL", "https://cf-opencode.chester-hill-solutions.workers.dev");
const TOKEN = config("API_TOKEN") || config("ABOITEAU_API_TOKEN");
const CONV = config("ABOITEAU_CONVERSATION", "education-intel");

if (!TOKEN) {
  console.error("alert-forward: no API_TOKEN in environment or .dev.vars");
  process.exit(2);
}

async function api(pathname) {
  const url = BASE + pathname;
  try {
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`${pathname} returned HTTP ${res.status}`);
    return res.json();
  } catch (cause) {
    if (!/fetch failed|ENOTFOUND|EAI_AGAIN/i.test(String(cause?.message ?? cause))) throw cause;
    // The sandbox resolver can be absent while direct IPs still work.
    return curlJson(url, { authorization: `Bearer ${TOKEN}` });
  }
}

function curlJson(url, headers = {}, body) {
  return JSON.parse(curlText(url, headers, body));
}

function curlText(url, headers = {}, body) {
  const target = new URL(url);
  const ip = resolveIPv4(target.hostname);
  const args = [
    "-sS",
    "--resolve",
    `${target.hostname}:443:${ip}`,
    "-w",
    "\n%{http_code}",
  ];
  for (const [key, value] of Object.entries(headers)) args.push("-H", `${key}: ${value}`);
  if (body !== undefined) {
    args.push("-H", "content-type: application/json", "--data-binary", JSON.stringify(body));
  }
  const output = execFileSync("curl", [...args, url], { encoding: "utf8", maxBuffer: 4 << 20 });
  const at = output.lastIndexOf("\n");
  const status = Number(output.slice(at + 1).trim());
  const text = output.slice(0, at);
  if (!Number.isFinite(status) || status < 200 || status >= 300) {
    throw new Error(`${target.pathname} returned HTTP ${status || "unknown"}`);
  }
  return text;
}

function resolveIPv4(host) {
  const output = execFileSync("dig", ["+short", "@1.1.1.1", host, "A"], { encoding: "utf8" });
  const ip = output
    .split("\n")
    .map((value) => value.trim())
    .find((value) => /^\d+\.\d+\.\d+\.\d+$/.test(value));
  if (!ip) throw new Error(`could not resolve ${host}`);
  return ip;
}

function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { forwarded: {} };
  }
}

function markForwarded(state, turnID) {
  state.forwarded[turnID] = new Date().toISOString();
  const ids = Object.keys(state.forwarded);
  for (const id of ids.slice(0, Math.max(0, ids.length - 200))) delete state.forwarded[id];
  mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
}

function urgent(reply) {
  if (/^\s*ALERT:/im.test(reply)) return true;
  const match = reply.match(/\burgent=(\d+)/i);
  return match ? Number(match[1]) > 0 : false;
}

function headline(reply) {
  const line = reply
    .split("\n")
    .map((value) => value.replace(/^#+\s*/, "").trim())
    .find((value) => value.startsWith("ALERT:"));
  return (line ?? reply.split("\n").find(Boolean) ?? "Education intelligence alert")
    .replace(/^ALERT:\s*/i, "")
    .slice(0, 140);
}

function slack(text) {
  const url = config("ALERT_SLACK_WEBHOOK");
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(20_000),
  }).then((res) => {
    if (!res.ok) throw new Error(`Slack webhook returned ${res.status}`);
  }).catch((cause) => {
    if (!/fetch failed|ENOTFOUND|EAI_AGAIN/i.test(String(cause?.message ?? cause))) throw cause;
    curlText(url, {}, { text });
  });
}

function email(subject, body) {
  if (!existsSync(EMAIL_SCRIPT)) throw new Error(`send-email script missing: ${EMAIL_SCRIPT}`);
  execFileSync(
    "python3",
    [EMAIL_SCRIPT, config("ALERT_EMAIL_TO"), subject, body],
    { stdio: "inherit" },
  );
}

function desktop(subject, body) {
  const esc = (value) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  execFileSync("osascript", [
    "-e",
    `display notification "${esc(body.slice(0, 400))}" with title "${esc(subject)}" sound name "Glass"`,
  ]);
}

async function send(subject, body) {
  const text = `*${subject}*\n\n${body}`;
  if (config("ALERT_SLACK_WEBHOOK")) return slack(text);
  if (config("ALERT_EMAIL_TO") && config("SEND_EMAIL_GMAIL_USER") && config("SEND_EMAIL_GMAIL_APP_PASSWORD")) {
    return email(subject, body);
  }
  return desktop(subject, body);
}

async function main() {
  if (TEST) {
    const subject = "[TEST] Aboiteau urgent push";
    const body = "ALERT: test notification from alert-forward.mjs\n\nIf you can read this, the channel works.";
    if (DRY) return console.log("dry-run:", subject);
    await send(subject, body);
    return console.log("sent test alert");
  }

  const automation = await api(
    `/api/conversations/${encodeURIComponent(CONV)}/workspace/automation`,
  );
  const runs = [...(automation.runs ?? [])].sort((a, b) => b.at - a.at);
  const state = readState();

  // Watch the newest run for the failures that otherwise stay silent: blocked
  // admission, a failed turn, or a run still queued/running well past its slot.
  const OVERDUE_MS = 45 * 60 * 1000;
  const latest = runs[0];
  if (latest && !state.forwarded[`watch:${latest.runID}`]) {
    const key = `watch:${latest.runID}`;
    if (latest.status === "blocked") {
      const subject = "[EDUCATION WATCH] daily run blocked";
      const body = `The daily education-intel run did not start.\n\nReason: ${latest.reason ?? "unknown"}`;
      if (DRY) return console.log("dry-run watch:", key, subject);
      await send(subject, body);
      markForwarded(state, key);
      return console.log("forwarded", key, subject);
    }
    if (latest.turnID) {
      try {
        const turn = (
          await api(`/api/conversations/${encodeURIComponent(CONV)}/turns/${latest.turnID}`)
        ).turn;
        if (turn.state === "failed") {
          const subject = "[EDUCATION WATCH] daily run failed";
          const body = `The daily education-intel run failed.\n\nTurn: ${latest.turnID}\nReason: ${turn.admissionFailure ?? turn.lastTurnError ?? "unknown"}\nNext: ${turn.nextAction ?? "inspect the conversation"}`;
          if (DRY) return console.log("dry-run watch:", key, subject);
          await send(subject, body);
          markForwarded(state, key);
          return console.log("forwarded", key, subject);
        }
        if (
          (turn.state === "queued" || turn.state === "running") &&
          typeof latest.at === "number" &&
          Date.now() - latest.at > OVERDUE_MS
        ) {
          const minutes = Math.round((Date.now() - latest.at) / 60000);
          const subject = "[EDUCATION WATCH] daily run overdue";
          const body = `The daily education-intel run has not settled after ${minutes} minutes.\n\nTurn: ${latest.turnID}\nState: ${turn.state}`;
          if (DRY) return console.log("dry-run watch:", key, subject);
          await send(subject, body);
          markForwarded(state, key);
          return console.log("forwarded", key, subject);
        }
      } catch {
        // A read failure is not evidence of a failed run; normal forwarding retries.
      }
    }
  }

  for (const run of runs) {
    if (!run.turnID || state.forwarded[run.turnID]) continue;
    let turn;
    try {
      turn = (await api(`/api/conversations/${encodeURIComponent(CONV)}/turns/${run.turnID}`)).turn;
    } catch {
      continue;
    }
    if (turn.state !== "completed") continue;

    const reply = (
      await api(`/api/conversations/${encodeURIComponent(CONV)}/turns/${run.turnID}/reply`)
    ).reply;
    if (!reply) continue;
    const isUrgent = urgent(reply);
    const isBrief = /brief=yes/i.test(reply);
    if (!isUrgent && !isBrief) {
      markForwarded(state, run.turnID);
      continue;
    }

    const subject = isUrgent
      ? `[EDUCATION ALERT] ${headline(reply)}`
      : `[EDUCATION BRIEF] ${run.localDate ?? new Date().toISOString().slice(0, 10)}`;
    if (DRY) {
      console.log(isUrgent ? "dry-run urgent:" : "dry-run brief:", run.turnID, subject);
      return;
    }
    await send(subject, reply);
    markForwarded(state, run.turnID);
    console.log("forwarded", run.turnID, subject);
    return;
  }
  console.log("no alert or brief to forward");
}

main().catch((error) => {
  console.error("alert-forward:", error.message ?? error);
  process.exit(1);
});
