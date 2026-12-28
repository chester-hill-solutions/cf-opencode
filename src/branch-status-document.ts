import { turnsBackend as backend } from "./blood/api-turns"

/** Only the server's canonical HTTPS origin is substituted. The host supplies all receipt data after initialization. */
export function statusDocument(endpoint: URL) {
  return template.replace("__WORK_ORIGIN__", backend.branchStatusOrigin(endpoint.origin))
}

const template = String.raw`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="work-origin" content="__WORK_ORIGIN__">
<title>Branch status</title>
<style>
* { box-sizing:border-box }
:root { color-scheme: light dark; font: 14px/1.45 var(--font-sans, system-ui, sans-serif);
  color:var(--color-text-primary, light-dark(#182823,#ebf4ee)); --muted:var(--color-text-secondary,light-dark(#506358,#a4b9ae));
  --edge:var(--color-border-tertiary,light-dark(#dce7e1,#35483f)); --accent: light-dark(#136349,#8be2bc) }
body { margin:0; overflow-wrap:anywhere }
main { padding:1rem; max-width:56rem; margin:auto }
header,footer { display:flex; align-items:center; gap:.65rem; flex-wrap:wrap }
header { justify-content:space-between }
small,dt { color:var(--muted); font-size:.9rem }
h1 { font-size:1.3rem; margin:.2rem 0; line-height:1.24 }
#state { background:light-dark(#e4f5ee,#203c33); color:var(--accent); border-radius:1rem; padding:.25rem .75rem; font-weight:600 }
p { margin:.55rem 0 }
details { padding:.75rem 0; border-block:1px solid var(--edge); margin:.8rem 0 }
summary,button { cursor:pointer; font:inherit; font-weight:600 }
summary { color:var(--accent) }
dl { margin:.5rem 0 0; display:grid; gap:.45rem .8rem; grid-template-columns:auto minmax(0,1fr) }
dd { margin:0; font: .88rem/1.5 ui-monospace, monospace }
button { background:transparent; color:inherit; border:1px solid var(--edge); border-radius:.55rem; padding:.5rem .85rem; min-height:2.7rem }
button:focus-visible,summary:focus-visible { outline:2px solid var(--accent); outline-offset:3px }
#open { color:light-dark(white,#173329); background:var(--accent) }
button:disabled { opacity:.65; cursor:wait }
#note { color:var(--muted); margin-bottom:0 }
</style></head>
<body><main>
<header><div><small>Aboiteau branch &middot; Read only</small><h1 id="slot">Branch status</h1></div><span id="state" hidden></span></header>
<section id="result" hidden>
<p id="progress" aria-live="polite"></p><p id="attention" role="status"></p>
<details><summary>Checkpoint and revision</summary>
<dl><dt>Pinned commit</dt><dd id="base"></dd><dt>Checkpoint</dt><dd id="checkpoint"></dd>
<dt>Branch</dt><dd id="branch"></dd><dt>Turn</dt><dd id="turn"></dd></dl>
</details>
<footer><button id="refresh" hidden>Refresh status</button><button id="open" hidden>Open in Work</button></footer>
</section>
<p id="note" role="status" aria-live="polite">Connecting to the host&hellip;</p>
</main>
<script>
"use strict";
(() => {
  const el = id => document.getElementById(id);
  const text = (id, value) => { el(id).textContent = value };
  const version = "2026-01-26";
  const origin = document.querySelector('meta[name="work-origin"]').content;
  let connected = false, stopped = false, sequence = 0, pending, observer;
  let features = {}, slot, branch, revision, turn, link, delivered = false;
  let target = "*";
  function send(data) {
    if (!stopped && parent !== window) parent.postMessage({ jsonrpc:"2.0", ...data }, target);
  }
  function notify(method, params = {}) { send({ method, params }) }
  function clearPending() {
    if (pending) clearTimeout(pending.timer);
    pending = undefined;
    el("refresh").disabled = el("open").disabled = false;
  }
  function stop(message) {
    clearPending();
    observer?.disconnect();
    stopped = true;
    el("result").hidden = el("state").hidden = true;
    link = slot = branch = revision = turn = undefined;
    text("slot", "Branch status");
    for (const id of ["state","progress","attention","base","checkpoint","branch","turn"]) text(id, "");
    text("note", message);
  }
  function request(method, params) {
    if (pending || stopped) return;
    const id = ++sequence;
    el("refresh").disabled = el("open").disabled = true;
    pending = { method, id, timer:setTimeout(() => {
      clearPending();
      if (method === "ui/initialize") stop("Use the text receipt in your client.");
      else text("note", "No response from the host. This status may be out of date.");
    }, 12000) };
    send({ id, method, params });
  }
  function workLink(data, hash) {
    if (!origin || !turn || typeof data.workURL !== "string") return;
    let url;
    try { url = new URL(data.workURL) } catch { return }
    const key = url.searchParams.get("conversation") || "";
    if (url.origin !== origin || url.username || url.password || url.hash || url.pathname !== "/workspace/") return;
    if (!/^tenant:[a-z0-9_-]{1,64}:agent:[a-z0-9_-]{1,64}:branch:/i.test(key)) return;
    if (!key.endsWith(":branch:" + hash + ":" + slot) || key.split(":").length !== 7) return;
    if (url.searchParams.size !== 2 || url.searchParams.get("turn") !== turn) return;
    return url.href;
  }
  function checkpoint(info) {
    if (!info) return "No snapshot";
    if (info.sourceRestoreFailure || info.sourceFailure || info.workspaceFailure) return "Check recovery in Work";
    if (info.checkpointPending) return "Pending";
    if (info.activityAfterCapture) return "New activity since capture";
    const date = new Date(info.workspaceCheckpointAt);
    if (Number.isFinite(info.workspaceCheckpointAt) && !isNaN(date.valueOf())) return date.toLocaleString();
    return info.sourceSHA256 ? "Source captured" : "No snapshot";
  }
  function label(value) {
    if (typeof value !== "string" || !/^[a-z_]{1,48}$/.test(value)) return "Unknown";
    return value[0].toUpperCase() + value.slice(1).replaceAll("_", " ");
  }
  const milestones = new Map([
    ["tool_observed", "Tool activity recorded"],
    ["step_observed", "Execution step recorded"],
    ["completed_unsettled", "Waiting for usage settlement."],
    ["failed_unsettled", "The turn failed. Usage settlement is pending."],
    ["stop_settled", "Turn stopped and usage settled."],
    ["retrying", "Retrying after a temporary failure."],
  ]);
  const attention = new Map([
    ["approval", "Waiting for approval in Work."],
    ["settlement", "Usage settlement needs review in Work."],
    ["outcome_unknown", "Check the outcome in Work before retrying."],
  ]);
  function render(result) {
    const data = result?.structuredContent;
    if (result?.isError || !slot || data?.slot !== slot) return stop("Status unavailable. Check the branch grant in your client.");
    const parts = typeof data.workingBranch === "string" && /^aboiteau\/([a-f0-9]{64})\/([a-z][a-z0-9-]{0,27})$/.exec(data.workingBranch);
    if (!parts || parts[2] !== slot || (branch && branch !== data.workingBranch) ||
        typeof data.expectedBaseCommit !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(data.expectedBaseCommit) || (revision && revision !== data.expectedBaseCommit)) {
      return stop("The branch changed. Request a new status.");
    }
    branch = data.workingBranch;
    revision = data.expectedBaseCommit;
    const claimed = data.status === "claimed";
    if (!["unused","unclaimed","claimed","unavailable"].includes(data.status) ||
        (claimed && (!data.turn || typeof data.turn.id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(data.turn.id))) ||
        (turn && data.turn?.id !== turn)) return stop("The turn changed. Request a new status.");
    turn = claimed ? data.turn.id : undefined;
    link = workLink(data, parts[1]);
    el("state").hidden = el("result").hidden = false;
    text("slot", slot);
    text("state", label(claimed ? data.turn.state : data.status));
    const empty = data.status === "unavailable" ? "The original receipt is unavailable." : "No order has been accepted for this slot.";
    const progress = claimed ? data.turn.progress : null;
    const detail = claimed && progress !== data.turn.state ? milestones.get(progress) || label(progress) : "";
    text("progress", claimed ? detail : empty);
    text("attention", claimed ? attention.get(data.turn.attention) || "" : "");
    text("base", revision);
    text("checkpoint", checkpoint(data.recovery));
    text("branch", branch);
    text("turn", turn || "No turn");
    el("refresh").hidden = !features.serverTools;
    el("open").hidden = !features.openLinks || !link;
    text("note", features.serverTools ? "Refresh to check for changes." : "Run branch_status again for updates.");
  }
  function context(data) {
    if (data?.theme === "dark" || data?.theme === "light") document.documentElement.style.colorScheme = data.theme;
  }
  function initialized(result) {
    if (result?.protocolVersion !== version || !result.hostCapabilities) return stop("Use the text receipt in your client.");
    features = result.hostCapabilities;
    context(result.hostContext);
    connected = true;
    notify("ui/notifications/initialized");
    observer = new ResizeObserver(() => notify("ui/notifications/size-changed", {
      height:Math.ceil(el("note").closest("main").getBoundingClientRect().height)
    }));
    observer.observe(document.querySelector("main"));
    text("note", "Waiting for the status receipt...");
  }
  function response(message) {
    if (!pending || message.id !== pending.id) return;
    const method = pending.method;
    clearPending();
    if (method === "ui/initialize") return initialized(message.result);
    if (method === "tools/call") return render(message.error ? null : message.result);
    text("note", message.error || message.result?.isError ? "The host declined the link. Open Work from your client." : "Work link sent to the host.");
  }
  window.addEventListener("message", event => {
    const msg = event.data;
    if (stopped || event.source !== parent || !msg || msg.jsonrpc !== "2.0") return;
    if (target !== "*" && target !== event.origin) return;
    if (msg.method === "ui/resource-teardown") {
      send({ id:msg.id, result:{} });
      return stop("View closed.");
    }
    if (!msg.method) {
      if (!connected && pending && pending.id === msg.id && event.origin !== "null") target = event.origin;
      return response(msg);
    }
    if (!connected) return;
    if (msg.method === "ui/notifications/tool-cancelled") return stop("Status request cancelled.");
    if (msg.method === "ui/notifications/host-context-changed") return context(msg.params);
    if (msg.method === "ui/notifications/tool-input" && !slot) {
      const value = msg.params?.arguments?.slot;
      if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,27}$/.test(value)) return stop("Invalid branch slot.");
      slot = value;
    }
    if (msg.method === "ui/notifications/tool-result" && !delivered) {
      delivered = true;
      render(msg.params);
    }
  });
  el("refresh").onclick = () => {
    if (slot && features.serverTools && !pending) {
      text("note", "Checking status...");
      request("tools/call", { name:"branch_status", arguments:{ slot } });
    }
  };
  el("open").onclick = () => {
    if (link && features.openLinks) request("ui/open-link", { url:link });
  };
  request("ui/initialize", { protocolVersion:version, appInfo:{ name:"aboiteau-branch-status", version:"1.0.0" }, appCapabilities:{ availableDisplayModes:["inline"] } });
})();
</script></body></html>`
