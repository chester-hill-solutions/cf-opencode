# Browser handover research — RFB/VNC for a headed CrabScape browser

> **Status: research only, 2026-12-02.** This document informs R2-12
> ([roadmap §5.7.7](../roadmap.md#browser-handover)). Nothing here is
> implemented, deployed or qualified. It does not close a gate. Where a claim
> could not be tied to a primary source it is marked **UNVERIFIED**.

## Scope and method

Question: can a person take over a conversation's CrabScape browser for a
blocked step — captcha, 2FA, payment, consent, a sensitive origin — see the
real browser window, and hand it back without the agent acting at the same time?

The research used three primary-source passes:

1. **Local upstream.** `crab-browser` checkout at `71d335ec` (deployment pin is
   still `480efa31`): `rust/crab-headless`, `crab-browser-core`, and the
   `AGENT-SURFACE.md` / `INTERACTION-SURFACE.md` / `MASTER-PLAN.md` contracts.
2. **Protocol and server.** RFC 6143, the living `rfbproto` document, x11vnc
   source/man page, TigerVNC, noVNC, websockify, Chromium Ozone docs.
3. **Platform and prior art.** Cloudflare Workers/Containers/DO docs,
   Cloudflare's VNC-over-Access guide, Browserbase, Steel, Hyperbrowser, Kernel,
   Anchor, Browserless, Skyvern, Selenium Docker, and NVD/CISA/Forescout
   security sources.

No live VNC session, benchmark or Cloudflare relay was run. Performance numbers
below are either arithmetic from the protocol or explicitly cited measurements;
compression ratios are **not** measured and are marked accordingly.

---

## 0. What changes in the plan

1. **RFB is justified by browser chrome, not by preference.** CDP screencast is
   a Page-domain surface: one tab, no browser UI, no native file/print/permission
   dialogs, no WebAuthn prompt. Those are exactly the approval moments. Anchor
   ships the same split — headful → VNC, headless → CDP — and open-sourced
   `GoVNC` for it. RFB is the correct layer for *handover*.
2. **RFB forces headed mode.** Chromium's headless Ozone platform renders to PNG
   dumps and exposes no live framebuffer or documented input path. A VNC server
   needs an X display. So "handover-capable" means `--headed` on Xvfb, with the
   existing `Chrome/...` UA and 1280×900 window.
3. **Terminate the WebSocket at the relay, not in the Durable Object.** Forward
   the upgrade with `getTcpPort(port).fetch(request)` and let the relay speak
   WS↔RFB. The DO becomes a transparent proxy: no per-frame JS, no RFB parsing,
   no per-message billing.
4. **The lease must be real and server-enforced.** No product in the prior-art
   set ships one; Skyvern's "Take control" resets on reconnect, Browserless
   allows five interactive viewers, Steel tells integrators to pause the agent
   themselves. RFB's `shared-flag` is not a lease. We need `owner + epoch + TTL +
   reason`, with the epoch checked on every agent action.
5. **A single-use ticket fights RFB reconnects.** RFB has no session resumption.
   Use a short-lived signed *redeem* ticket that exchanges for a lease-scoped,
   reconnectable session token with a hard TTL. The lease lives in durable
   storage, not in the WebSocket.
6. **Do not put the VNC socket in the shared support directory.** The harness
   `agent` user is UID 1001, the same UID the browser uses for its support
   directory. Anything the browser writes there is reachable by the agent's
   shell, so the agent could bypass the lease and drive the browser directly.
   Keep the VNC socket in a browser-private volume and put the relay on the
   other side of a ticket.
7. **TLS belongs at the WebSocket hop.** noVNC cannot use x11vnc's TLS at all: it
   implements only VeNCrypt *Plain*. RFB stays on a loopback or `0700` Unix
   socket for its whole life.
8. **The prior art's best patterns are about stopping, not starting.** A
   server-side view-only scope, a typed completion event, a disconnect grace
   period, a "done ≠ success" verification step, and a kill switch after a
   sensitive credential is entered.

---

## 1. Local baseline

### 1.1 What `crab-headless` already does

| Fact | Source |
|---|---|
| `--headed` launches Chromium with `--window-size=1280,900 --window-position=0,0`; the emulated viewport stays 1280×800 | [`cdp.rs` `mode_arguments`](https://github.com/chester-hill-solutions/crab-browser/blob/71d335ec/rust/crab-browser-core/src/cdp.rs) |
| `--disable-extensions`, `--disable-sync`, `--mute-audio`, `--remote-debugging-pipe` are already set | same |
| The entrypoint starts `Xvfb :99 -screen 0 1280x900x24 -nolisten tcp -ac` | [`entrypoint.sh`](https://github.com/chester-hill-solutions/crab-browser/blob/71d335ec/rust/crab-headless/entrypoint.sh) |
| The image is `debian:bookworm-slim` + Chromium + Xvfb; it does **not** install a VNC server | [`Dockerfile`](https://github.com/chester-hill-solutions/crab-browser/blob/71d335ec/rust/crab-headless/Dockerfile) |
| The container is read-only, `/tmp` is a 512 MiB `noexec,nosuid` tmpfs, `/data` is the only writable path | [`install.sh`](https://github.com/chester-hill-solutions/crab-browser/blob/71d335ec/rust/crab-headless/install.sh) |
| A loopback TCP bridge exists with a `0600` token file, ≥16 bytes, constant-time auth, and `--tcp-allow-remote` opt-in | [`tcp.rs`](https://github.com/chester-hill-solutions/crab-browser/blob/71d335ec/rust/crab-headless/src/tcp.rs) |
| The README says headed mode "still needs no display server and no VNC"; the agent reads pixels through CDP | [`README.md`](https://github.com/chester-hill-solutions/crab-browser/blob/71d335ec/rust/crab-headless/README.md) |
| No `x11vnc`, `noVNC`, `websockify` or RFB code exists anywhere in the checkout | local grep, 2026-12-02 |

Measured headed receipt (upstream `INTEGRATION.md`): Linux image, UID 1001,
215 MiB / 36 % CPU one-shot smoke, discovery 873 ms, 28/70 tools, clean SIGTERM.

### 1.2 The cooperation contract already exists — for the desktop

`AGENT-SURFACE.md` defines a mature person↔agent model that `crab-headless` does
not implement:

| Concept | Meaning |
|---|---|
| `get_cooperation.tabs` | per-tab `owned / shared / person / unclaimed / other-session`, with `can_read`, `can_write`, `reason`, `needs_fresh_read` |
| `takeOverTab`, `resumeSharedTab`, `shareTab`, `keepAgentTab`, `handAgentTabBack`, `stopSharingTab` | named transitions |
| `reason: person_takeover` | a write is refused, not merely labelled |
| `stale_authority` | a read that completed after control moved still returns data, flagged |
| `handback_note`, `handoff.created { handoff_id, tab_id, kind }` | the hand-back record |
| "A person's control stops the next mutation, not just labels it." | the enforcement rule |

This is the vocabulary to project onto the display lease. Do not invent a second
one. The headless service has none of it: its 28 tools do not include
`ask_user`, `get_cooperation` or any handoff verb.

### 1.3 Harness trust layout

| Fact | Source |
|---|---|
| Control server runs as root; OpenCode and tools run as `agent` UID 1001 | `Dockerfile`, `entrypoint.sh` |
| The browser runs as UID 1001 and its support dir is `0700` | `docs/runbooks/agent-browser.md` |
| `crab-mcp` is spawned by OpenCode as `agent` and reads the support-dir socket | `runtime/opencode/crab-browser/server.ts` |
| The DO reaches the container with `container.getTcpPort(4001)`; `authorizedControlPort` rebuilds the `Request` and adds `Authorization` | `src/conversation/runtime.ts` |
| There is no WebSocket code in the Worker or control server today; events are SSE only | local grep, 2026-12-02 |
| The browser attachment env is a four-value allowlist | `src/browser-attachment.ts` |

**Consequence:** the support directory is agent-readable by construction. A VNC
socket placed there is reachable by the agent's shell, which can speak RFB
directly and bypass any lease enforced in the relay. The trust boundary for VNC
must be *outside* that directory.

---

## 2. Architectures

### 2.1 Standalone host (recommended first)

```
browser container                        host                         harness container
┌──────────────────────┐        ┌────────────────────────┐        ┌────────────────────┐
│ Xvfb :99             │        │ relay (product server) │        │ control server root │
│ x11vnc view.sock     │◄───────│ ticket / lease check   │◄──wss──│ Work viewer        │
│ x11vnc control.sock  │  unix  │ noVNC static assets    │        │ OpenCode (agent)   │
│ Chromium (headed)    │        │                        │        │                    │
└──────────────────────┘        └────────────────────────┘        └────────────────────┘
        │ vnc volume (0700, NOT mounted into harness)   │ support volume (1001, MCP)
```

- `x11vnc -rfbport 0 -unixsock /run/vnc/view.sock -viewonly -forever -shared`
  always on.
- A second instance on `control.sock` is started only while a control lease is
  armed, with `-forever -nevershared -repeat`.
- The VNC volume is mounted **only** into the browser container and the host
  relay. The harness never mounts it. The agent cannot reach the socket.
- The host relay validates the ticket, chooses the socket, and serves noVNC.
- No TCP port is published; no container network path reaches RFB.

This is the only shape found that both (a) gives a real browser window and
(b) keeps the agent out of the raw stream.

### 2.2 Hosted (Cloudflare) options

| Option | Path | Isolation | Cost / risk |
|---|---|---|---|
| **H1 — external browser + tunnel** | viewer → Worker → Conversation DO → harness `:4001` WS relay → `cloudflared access tcp` → browser `127.0.0.1:5900` | The agent shares the harness network namespace and can reach the tunnel's local port; it needs the ticket to use the relay, but raw RFB is reachable if the tunnel port is local. Same-trust-domain caveat. | Reuses the tunnel already planned for MCP. One extra long-lived stream through the control server. |
| **H2 — browser as a Cloudflare Container** | viewer → Worker → **Browser DO** → `getTcpPort(5900).fetch(upgrade)` → `websockify`/relay → x11vnc | Clean: the harness DO cannot reach another DO's container. The Browser DO is the gate. | New DO class and image; MCP still needs its own transport; container sleep discards disk; 6 h inactivity cap. |
| **H3 — Spectrum raw TCP** | Spectrum → Worker `connect()` → DO `connect()` → container | No identity layer; one port per zone; Pro/Business only; no TLS termination without Enterprise. | **Rejected.** Browsers cannot open raw TCP anyway. |

### 2.3 Platform facts that constrain all hosted options

- **One container per DO.** `ctx.container` is singular; a DO cannot reach
  another DO's container except through that DO's stub.
- **`@cloudflare/containers` is deprecated**; use `ctx.container.getTcpPort()`.
- **A VNC session cannot hibernate.** An open outbound socket or a long-lived
  `getTcpPort().fetch()` is a hibernate disqualifier. Eviction/deploy drops the
  tunnel; hibernatable WebSockets stay attached but the byte pipe does not.
- **RFB has no resumption.** Every reconnect is a fresh handshake.
- **WebSocket limits:** 32 MiB received message cap, 32,768 connections per DO,
  no documented idle timeout, 20-minute runtime-update grace. Incoming messages
  bill at 20:1; outgoing are free. DO duration at 128 MB is trivial (≈ $0.006/h);
  container compute dominates.
- **Cloudflare Access does not support Worker-level policies for WebSockets.**
  Use a hostname-based Access application. Browsers cannot set
  `CF-Access-Client-Id/Secret` on `new WebSocket()`; the browser mechanism is the
  `CF_Authorization` cookie. Service Auth is not supported for browser-rendered
  Access applications.
- **`connect()` cannot dial loopback or private addresses.** Use
  `container.getTcpPort(port)` for a container, or a tunnel/VPC for anything
  else. `getTcpPort(...).connect("10.0.0.x:5900")` is the container path;
  generic `connect("127.0.0.1:5900")` is not.

---

## 3. VNC server choice and configuration

### 3.1 x11vnc vs TigerVNC

| | x11vnc | TigerVNC `x0vncserver` |
|---|---|---|
| Attaches to existing Xvfb | yes | yes |
| Unix socket | `-unixsock path`; mode comes from `0777 & ~umask`, so put it in a `0700` dir | `-rfbunixpath path`, default mode `0600` |
| View-only | `-viewonly` global; `-viewpasswd` gives a second, view-only password on one instance | `-AcceptKeyEvents=0 -AcceptPointerEvents=0 -AcceptCutText=0`, but global per instance |
| TLS usable by noVNC | **no** (only VeNCrypt Plain) | yes (`RA2ne`/`X509Vnc` that noVNC implements) |
| Per-connection exclusivity | `-nevershared` drops other clients | `-QueryConnect` approval gate |
| Maturity / CVEs | mature; CVE-2020-29074 shm `0777`, CVE-2026-32064 no-auth deployment | mature; several decoder CVEs; CVE-2026-34352 `x0vncserver` permissions |
| Fit for this design | **good** if the relay is the TLS/auth boundary | **good** if you want hard-wired input denial and an approval gate |

Because noVNC cannot use x11vnc's TLS, TLS termination at the WebSocket hop is
mandatory either way. That removes x11vnc's main disadvantage. The deciding
factor is view-only granularity:

- **x11vnc** can serve view and control on **one** process with two passwords,
  but the browser would then need the VNC password — a secret we do not want to
  hand to the viewer.
- **Two x11vnc instances** (view-only always, control on demand) give a true
  server-side "no input path" for view-only and protocol-level exclusivity for
  control. Cost: two pollers during a lease; `-norepeat` is global X state, so
  run `-repeat` on both and let the client auto-repeat. Never use
  `-grabkbd`/`-grabptr` on both. **UNVERIFIED** that two instances on one Xvfb
  are explicitly supported, though nothing prevents it (x11vnc is an ordinary X
  client).
- **TigerVNC** needs two instances for the same split, but each can hard-wire
  input denial at the protocol layer.

**Recommendation:** two x11vnc instances on Unix sockets for the first slice.
It is the smallest change to the current image and gives the strongest view-only
guarantee. Evaluate `x0vncserver` if we want native RA2ne or `-QueryConnect`.

### 3.2 Flags that matter

| Flag | Why |
|---|---|
| `-rfbport 0` | disables TCP entirely; only the Unix socket exists |
| `-unixsock /run/vnc/view.sock` | socket in a `0700` directory; the directory is the ACL |
| `-forever` | **`-once` is the default**; without this the server exits after one viewer |
| `-shared` (view) / `-nevershared` (control) | multiple watchers vs one controller |
| `-viewonly` | server reads and discards KeyEvent/PointerEvent/ClientCutText; the effect is dropped, not the bytes |
| `-repeat` | avoids the two-instance X autorepeat fight |
| `-wait 5 -defer 5` | default 20 + 20 is a ~40 ms server-side floor; 5 + 5 is ~10 ms |
| keep XDAMAGE on | `-noxdamage` falls back to slower scanline polling |
| pin `-scrollcopyrect :cr` | CopyRect turns a scroll into ~16 bytes; slow-link heuristics may disable it |
| `-speeds` | pin read/bandwidth/latency instead of per-instance estimation |
| `-noipv6 -nolookup` | no IPv6 listener, no DNS stalls |
| `-flag /run/vnc/ready -rmflag /run/vnc/alive` | readiness and PID without `sleep`; the flag file carries the PID |
| `-nopw` | only when the socket is the auth boundary; suppress the warning deliberately |

Do **not** use `-ssl` / `-vencrypt` with noVNC: it only implements VeNCrypt
Plain, and Plain sends the password in cleartext over the WebSocket. TLS is at
the WS hop.

### 3.3 View-only mechanics

`x11vnc -viewonly` is a two-layer drop inside the server: a per-client
`viewOnly` flag plus a global `view_only`, with `eat_viewonly_input()` clearing
queued X events. LibVNCServer still parses the message and only skips the
effect. That is why a relay cannot enforce view-only by "dropping type 4/5/6":
it would desynchronise the stream, and it would miss the `gii` (253) input
channel and the `xvp` (250) shutdown message. Either run a second server
instance, or implement a full length-aware RFB parser — and do not do the latter
inside the trust boundary.

noVNC's own `viewOnly` is JavaScript only (`if (this._viewOnly) return;`) and is
not a control.

---

## 4. noVNC and the relay

| Requirement | Reality |
|---|---|
| Transport | binary WebSocket frames carrying an opaque RFB byte stream; `binaryType = "arraybuffer"` |
| Subprotocols | not used; `wsProtocols` is empty by default; `binary`/`base64` are legacy |
| Text frames | websockify closes with 1003; the relay must forward binary only |
| Secure context | noVNC logs an error outside a secure context and warns of crashes; serve it over TLS |
| Resize | use `resize: scale`; `remote` sends `SetDesktopSize` and fights the fixed Xvfb geometry |
| Clipboard | Extended Clipboard rides `ClientCutText`; it is a view-only casualty and a data channel |
| Tuning | `compressionLevel` default 2, `qualityLevel` default 6; encoding preference is client-driven |

A plain byte relay is therefore sufficient. Chunk server→client at 16–64 KiB,
preserve order, apply backpressure, and reconnect with backoff. The relay does
not need to understand RFB at all.

**Relay placement matters more than relay code.** In the standalone design the
relay runs on the host and connects to the browser's Unix socket. In H1 it runs
in the harness control server (Bun `server.upgrade`) and connects to the tunnel's
local TCP port. In H2 the Browser DO forwards the upgrade to `:5900`. In all
cases the DO, when present, only forwards; it never parses frames.

**Spike needed:** `authorizedControlPort` in `src/conversation/runtime.ts`
rebuilds the `Request` and sets `Authorization`. Cloudflare's documented shape
forwards the original request. Verify that a WebSocket upgrade survives that
wrapper before committing to H1.

---

## 5. The lease

### 5.1 Why a real one

The prior art is a warning, not a template:

- Skyvern: "'Take Control' state resets to 'agent' after every VNC
  reconnection." The lease is client state.
- Browserless: five concurrent viewers, all interactive by default.
- Steel: "Stop all of your agent's browser actions while the person works. If
  the agent and the person act at the same time, one of them can leave the page,
  type over the other's input, or send a form twice." The pause is the
  integrator's job.
- RFB `ClientInit.shared-flag` only disconnects other RFB clients. It has no
  owner, TTL, epoch, reason or release.

### 5.2 Proposed shape

```text
lease {
  id, conversation, scope: "view" | "control",
  owner, epoch, issuedAt, expiresAt,
  state: "armed" | "active" | "held" | "released" | "expired",
  reason?: "person_takeover" | "operator_release" | "timeout" | "revoked"
}
```

- **Control is exclusive.** A new control redeem closes the previous control
  WebSocket (and the `-nevershared` control listener backs this up at the RFB
  layer). A second control request is refused or downgraded to view.
- **View is not exclusive.** Multiple watchers are allowed, each on a `view`
  ticket.
- **The epoch is the fence.** Every agent action carries the epoch it believes
  is current. The harness/browser refuses a mutating verb whose epoch is stale
  with `reason: person_takeover` (projected as upstream's `can_write: false`).
  Reads may complete with `stale_authority`, but the next write revalidates and
  requires a fresh read.
- **Release re-reads.** On release, emit `browser.handover { leaseId, operator,
  duration, finalUrl, screenshot }` and set `needs_fresh_read: true`. The agent
  re-snapshots before acting.
- **Reconnect does not reset the lease.** The lease lives in durable storage;
  the WebSocket is expendable.
- **Timeouts:** control lease 30 min, extendable; disconnect grace 2 min
  (Browserless uses 2 s; 2 min is friendlier for a 2FA detour); hold cap 2 h;
  view ticket 15 min. No viewer can strand a turn past the grace period.
- **Hold** is an explicit operator state that keeps the agent paused; it is not
  the same as "still connected".
- **Done is not success.** A release is the operator's verdict. The agent
  verifies page state before continuing, exactly as Steel and Browserless warn.

### 5.3 Where enforcement lives

| Layer | What it can enforce | Limit |
|---|---|---|
| RFB server | view-only (`-viewonly`), control exclusivity (`-nevershared`), no auth beyond socket | cannot fence the agent |
| Relay | ticket/lease validation, one control socket, close on revoke, audit | cannot stop a direct RFB client |
| Harness / `crab-headless` | `can_write: false`, `person_takeover`, epoch check, fresh-read | needs an upstream cooperation projection, or an MCP interposer |
| Agent prompt | "do not act while a human holds control" | advisory only; never the control |

The correct split is: RFB server for input denial, relay for auth/exclusivity,
harness for agent fencing. The prompt is not a control.

### 5.4 The agent-bypass problem

Because the harness `agent` UID is 1001 and the browser support dir is `0700`
UID 1001, the agent can read anything the browser writes there. If the VNC
control socket lives there, the agent can open it and drive the browser directly
— the lease is a correctness control, not a sandbox, and the agent is not
trusted against credentials (R1/E19 is open).

Two positions:

- **Standalone target:** browser-private VNC volume + host relay. The agent
  cannot reach the socket. This is the design in §2.1.
- **Hosted / expedient:** accept that the agent shares the trust domain and can
  bypass the lease; enforce it in the harness anyway to stop accidental
  concurrent action. Record the limit. Do not claim it is a security boundary.

The first is worth the extra volume. The second is a P1 shortcut only.

---

## 6. Tickets and authentication

Browsers cannot set `Authorization` on a WebSocket upgrade. Cloudflare's own
guidance is to read a token from a cookie or query parameter, and its Agents
docs recommend a signed, short-lived, user/room-scoped token. RFC 9700 still says
clients **must not** put access tokens in a URI query parameter; the practical
compromise is a capability, not a password:

| Property | Implementation |
|---|---|
| Signed | HMAC over `{conversation, scope, leaseId, epoch, exp, nonce}` |
| Short redeem window | 60–120 s to open the socket |
| Reconnectable | exchange the redeem ticket for a lease-scoped token valid until lease expiry, or allow re-redeem from an authenticated page |
| Scoped | `view` vs `control` in the ticket, checked server-side, not in CSS |
| Single control | a second control redeem closes the first |
| Revocable | by non-secret `leaseId`; revocation closes live sockets |
| Audience-bound | `Origin` check; optional IP allow-list |
| Never logged | no ticket in access logs, referrers, analytics or support output |

For same-origin Work, prefer an `HttpOnly; Secure; SameSite=Strict` cookie scoped
to the viewer path over a query string. The query ticket remains the fallback for
cross-origin or Slack-opened links. Cloudflare Access uses the
`CF_Authorization` cookie; service tokens cannot be attached by a browser
WebSocket.

---

## 7. Security

### 7.1 The exact failure mode is a CVE

**CVE-2026-32064** (OpenClaw, CVSS 8.5, 2026-03-21): the sandbox browser
entrypoint "launches x11vnc without authentication for noVNC observer sessions";
a local attacker on loopback can "observe or interact" with the sandbox browser.
This is the design we must not ship: loopback treated as the boundary, no auth
on the RFB leg.

Supporting numbers: Forescout (2026-04-28) counted **>1.6 M exposed VNC
servers**, and **~60,000 with authentication disabled**; CISA/FBI/NSA advisory
AA25-343A (2025-12-09, rev. 2025-12-18) documents VNC-based OT intrusions using
"default, weak, or no passwords" and recommends "separate and audit view and
control functions" and time-limited remote access.

### 7.2 Protocol weaknesses

- RFC 6143 §9: no confidentiality, no integrity, only a weak password check.
- VNC Auth: DES over a 16-byte challenge, password truncated to 8 bytes.
- Security type `None` (1) is first-class and in-spec.
- x11vnc `-rfbauth` files are "NOT encrypted, only obscured with a fixed key".
- noVNC cannot use x11vnc's TLS; only VeNCrypt Plain, which is cleartext.
- `-unixsock` takes its mode from the umask; put it in a `0700` directory.

### 7.3 The trust boundary is the X display

Xvfb runs `-ac` (access control disabled). Any process in the browser container
that can open `:99` can drive Chromium — no VNC, no view-only, no lease. The
container is the security boundary. Do not co-tenant browsers in one container.
Keep `/tmp/.X11-unix` private; treat the X socket as root-equivalent within the
container.

### 7.4 What the human can do

A full desktop is a full browser:

- Omnibox navigation, including `file://` paths under `/data` (profile, cookies,
  audit log) — trusted operator, but a data-exposure path if the viewer is ever
  a third party.
- Native file picker: can browse the container filesystem.
- DevTools: `Ctrl+Shift+I` is available; `--disable-extensions` is already set,
  so extension installation is blocked at launch. DevTools still exposes
  cookies/localStorage to the operator.
- Clipboard: off by default; Extended Clipboard is both read and write.
- WebAuthn/passkeys: RFB can *show* the prompt, but the container has no
  platform authenticator. TOTP/SMS work; a platform-bound passkey likely does
  not, unless a virtual authenticator or a phone/hybrid bridge is added.
  **UNVERIFIED** for any specific site.
- Audio is muted (`--mute-audio`), so video/voice handover is out of scope.
- Screen readers cannot use a pixel stream. Accessibility is a real limitation.

### 7.5 Sensitive origins after handover

A human can navigate the agent's tab to a sensitive origin that the agent was
not allowed to visit. The launch-time `--allow-sensitive` list is checked on
navigation, not necessarily on every subsequent read. After a handover:

1. re-check the current origin against the allow-list;
2. mark the tab `needs_fresh_read`;
3. refuse agent reads/screenshots on a sensitive origin until the operator
   navigates away or explicitly grants the origin;
4. emit the origin in the handover event so the record is explicit.

Browserless's credential-fill kill switch is the reference: after a secret is
filled, close active streams, refuse new viewers, and refuse recording. We
should copy the *freeze* behaviour for the agent, not necessarily the viewer.

### 7.6 Recording and compliance

- Default: metadata only (lease id, operator, connect/disconnect, acquire/
  release/expire, final URL, completion reason). No keystrokes, no frames.
- Optional recording: `ffmpeg -f x11grab` on the display; treat the file as
  sensitive. A payment/2FA handover can put the container in PCI/PHI scope;
  this is a legal determination, not an engineering default.
- Never log the ticket or the full live URL. Steel, Skyvern and RFC 9700 all say
  the same thing for different reasons.

### 7.7 Cloudflare-specific

- Access for WebSockets must be a **hostname-based** application; Worker-level
  Access fails the upgrade.
- Browser-rendered Access VNC exists (`vncserver -localhost` + outbound tunnel +
  Access), but it is infrastructure-oriented; Service Auth is explicitly not
  supported for browser-rendered apps.
- Spectrum raw TCP is the wrong layer: no identity, one port per zone,
  Pro/Business for a Worker origin, TLS termination only on Enterprise.

---

## 8. Performance and cost

### 8.1 Bandwidth arithmetic

1280×800 = 1,024,000 px. Raw at 32 bpp = **4,096,000 B/frame**; 16 bpp =
2,048,000 B. A full-width 20 px text line = **102 KB** raw. A scroll rectangle
with CopyRect = **16 B** plus the header.

| Workload | Cost at 5 fps |
|---|---|
| Full-frame raw 32 bpp | ~20.5 MB/s (~164 Mbit/s) |
| Typing 10 text lines/s | ~1.0 MB/s (~8 Mbit/s) |
| Scrolling with CopyRect | negligible |

So the bandwidth question is entirely "is CopyRect working and is the damaged
region small?" Tight/ZRLE/Hextile ratios at 1280×800 are **not published** by
a first party; noVNC's docs have no bandwidth benchmark, and websockify's only
measurement is 2011-era WebSocket framing latency (1.8–9.6 ms). Any "VNC uses X
kbit/s" figure is folklore. Measure with `websockify --record` or relay byte
counters.

### 8.2 Latency knobs

| Source | Default | Tuned |
|---|---|---|
| screen poll `-wait` | 20 ms | 5 ms |
| update coalescing `-defer` | 20 ms | 5 ms |
| server-side floor | ~40 ms | ~10 ms |
| network RTT | 1× | irreducible |
| WS framing | ~1–10 ms | — |

Keep XDAMAGE on; `-noxdamage` detects changes more slowly. Pin
`-scrollcopyrect :cr` on a slow link. View-only can use `-wait 50 -sb` to save
CPU; control uses the tighter values.

### 8.3 Cost

- Cloudflare DO duration for a 3 h session at 128 MB ≈ 1,382 GB-s ≈ **$0.017**;
  10 fps of incoming messages ≈ 108,000 / 20 ≈ 5,400 billed requests ≈
  **$0.0008**. The container is the cost.
- Standalone: the browser container already exists; x11vnc adds a small process
  and, during a lease, a second poller. Xvfb is software-rendered; 4 GB / 2 CPU
  remains ample.
- Two x11vnc instances double the screen-poll CPU only while the control
  listener is armed.

---

## 9. Prior art

| Product | Transport | Auth | View vs control | Chrome/OS dialogs | Lease |
|---|---|---|---|---|---|
| Browserbase | not named; recording is CDP | `expiresIn` 60 s–6 h | "read-only" is CSS `pointer-events:none` | page-only | none |
| Steel | WebRTC H.264 20 fps (headful), page captures (headless) | `debugUrl` token, 24 h | `interactive=false` removable from URL | headful = whole screen | integrator pauses agent |
| Hyperbrowser | not named | `liveUrl` token, 12 h | `viewOnlyLiveView` | undocumented | none |
| Kernel | WebRTC | JWT query, `read`/`control`, TTL | server-side scope; live `KERNEL_SET_READ_ONLY` | chrome visible; `kiosk_mode` hides it | scope, no lease |
| Anchor | **RFB/VNC over WS** (GoVNC, no websockify) | scoped token, `one_time_use`, `allowed_ips` | server-side scope | full chrome incl. address bar | none |
| Browserless | same-origin WSS, JPEG/PNG frames | short-lived `?i=`, 30 s default | `interactable`, 5 viewers | optional `showBrowserInterface` | none |
| Skyvern | VNC | undocumented | Take/Stop control | whole desktop | resets on reconnect |
| Selenium Docker | x11vnc + noVNC | password `secret` | `SE_VNC_VIEW_ONLY` | whole X display | none |
| CDP screencast | base64 frames | CDP session | same credential | page target only | none |

**Patterns worth copying**

- Scoped token that encodes read-only server-side (Anchor, Kernel).
- Typed completion event with reasons `timeout / closed / viewerDisconnected /
  userDone / userFailed` (Browserless).
- 2 s disconnect grace, and "done does not prove success" (Browserless, Steel).
- Instruction card + persistent "you're in control" bar (Browserless, Skyvern).
- Sensitive-credential kill switch (Browserless).
- Audit: lease id, viewer identity, connect/disconnect, acquire/release/expire,
  completion reason. Never the URL.

**What no one ships:** a server-enforced single-controller lease with a fencing
epoch. That is our differentiator and the part we must build ourselves.

---

## 10. Recommendation and revised slices

**Adopt:** RFB via two x11vnc instances on Unix sockets (view always, control on
demand); a host/product relay for standalone; noVNC over WSS; a real lease with
epoch fencing; reconnectable lease tokens; server-side view-only; metadata-only
audit.

**Reject:** CDP screencast as the handover transport; x11vnc TLS with noVNC;
placing the VNC socket in the shared support dir; public 5900; Spectrum;
renderer-level "read-only"; KasmVNC (it breaks RFB and requires its own client).

| Slice | Work | Exit evidence |
|---|---|---|
| **P0 — spike** | x11vnc two sockets + Bun relay + noVNC scratch page on a Linux host | measured fps/latency/bytes; `-viewonly` proven; control exclusivity proven; teardown clean |
| **P1 — view-only** | browser-private VNC volume; host relay; `view` ticket; Work pane | operator watches a live task; agent cannot reach the socket |
| **P2 — control lease** | lease object, epoch, `browser.handover`, hold/timeouts, audit, control listener on demand | reconnect preserves lease; second control refused; agent write fenced; sensitive recheck |
| **P3 — hosted** | H1 tunnel relay (or H2 Browser DO if demand) | end-to-end through the hosted path; no public port; Access hostname app |

### Upstream asks

1. Bake `x11vnc` (or `x0vncserver`) into the `crab-headless` image, or ship a
   sidecar; the current image has no VNC server.
2. Port the `get_cooperation` / `can_write` / `needs_fresh_read` contract to
   `crab-headless`, with an epoch. Headless has none of it today.
3. Optional `--vnc` flag / socket contract, so the harness does not invent a
   second attachment vocabulary.
4. Optional handoff/`ask_user` verb, so the agent can request a human instead of
   the harness inferring it from `confirmation_required`.

### Decisions still open

- x11vnc vs TigerVNC `x0vncserver` for the shipped listener.
- Host relay (standalone) vs harness relay (hosted) as the only code path.
- Cookie vs query ticket for the viewer.
- Clipboard: permanently off, or an explicit per-lease grant.
- Passkey/WebAuthn stance: accept "TOTP/SMS only" or add a virtual authenticator.
- Recording: never, opt-in per lease, or a compliance requirement.

---

## 11. Limits of this research

- No live x11vnc/noVNC session, no RFB byte measurement, no Cloudflare relay.
- Two x11vnc instances on one Xvfb: architecture-inferred, **UNVERIFIED**.
- `--ozone-platform=headless` input injection: **UNVERIFIED**; irrelevant if we
  keep Xvfb.
- Access evaluating `CF_Authorization` on a WebSocket upgrade: implied by the
  browser mechanism, **UNVERIFIED** by an explicit statement.
- DO residency for a long-lived `getTcpPort().fetch()` proxy past 15 minutes:
  **UNVERIFIED**; use a sub-15-minute alarm or client heartbeat.
- Compression ratios and "typical" VNC bandwidth: **UNVERIFIED**; measure.
- Passkey behaviour in a container: **UNVERIFIED** for any specific site.
- No CVE-free claim: pin current x11vnc/LibVNCServer and monitor.

---

## 12. Deeper pass (2026-12-02)

### 12.1 KasmVNC — evaluated, not adopted

KasmVNC is the closest off-the-shelf "lease-native" VNC product found: it is an
Xvnc-based server with a built-in web server and client, and it has per-user
`read` / `write` / `owner` permissions that can be changed at runtime through
`/api/update_user`. It also ships clipboard data-loss prevention, keyboard rate
limits, IME support, watermarking, screen-region restrictions and brute-force
protection.

It is not usable as a drop-in behind our reviewer:

- KasmVNC "has broken from the RFB specification", its noVNC fork "will not work
  with legacy VNC servers", and a standard noVNC client needs a translating proxy
  (message whitelisting, 11-byte pointer events, `BinaryClipboard` → `ServerCutText`).
- Adopting it means adopting its server, its client and its Basic-Auth model, not
  our relay and noVNC.

Decision: stay with x11vnc + noVNC for P0. Revisit KasmVNC only if its
per-user permission API becomes more valuable than keeping our own lease and
viewer contract.

### 12.2 Clipboard and keyboard

- x11vnc `-nosel` disables all selection/cutbuffer exchange. The directional
  flags are `-noprimary`, `-nosetprimary`, `-noclipboard`, `-nosetclipboard`.
  Use `-nosel` for P1/P2 and enable clipboard only as an explicit per-lease
  grant.
- noVNC has no IME. Dead keys are an open issue (#350), and characters outside
  the BMP (emoji, CJK Ext-B) are known to be sent as surrogate halves (#2096).
  Handover is reliable for ASCII passwords, TOTP codes and common form input;
  it is not a general-purpose input method. KasmVNC is the option that has IME.
- `-input` can restrict key/mouse/button/clipboard classes per client, but it is
  ignored when global `-viewonly` is active. It is not a substitute for a second
  listener.

### 12.3 x0vncserver specifics

- `-AcceptKeyEvents`, `-AcceptPointerEvents`, `-AcceptCutText` are per-instance,
  not per-client; two instances are still needed for view vs control.
- `-AlwaysShared`, `-NeverShared` and `-DisconnectClients` control exclusivity;
  `-MaxConnectionTime`, `-MaxDisconnectionTime` and `-IdleTimeout` can enforce
  TTL at the server (verify the exact names in the pinned version).
- `-QueryConnect` prompts the user of the local desktop. There is no local user
  in a container, so it is not an approval mechanism for us.
- `-CompareFB` default 2 and `-PollingCycle` 30 ms are the performance knobs.

### 12.4 Fencing, precisely

Kleppmann's rule applies directly: the *resource* must remember the highest
fencing token and reject anything lower. A client that checks its own lease is
not enough. Map it as:

- the lease store issues a monotonically increasing `epoch` on every control
  acquire;
- the browser/lease store records `max_seen_epoch` per conversation and rejects
  any mutating MCP call carrying a lower epoch with `person_takeover`;
- the epoch is durable and restored with the conversation, not kept in the
  WebSocket or the relay.

This is what stops a paused agent from typing over the human after its lease
lapsed.

### 12.5 Cloudflare browser-rendered VNC

Cloudflare can render SSH, VNC and RDP in the browser for **self-hosted public
applications**. It is not available for private IPs or hostnames, works only on
domains/subdomains (not paths), does not support Bypass or Service Auth policies,
and does not control session length. For VNC, the user email prefix must match
the server username. It is a credible single-operator demo (one hostname, one
tunnel), not a per-conversation multi-tenant viewer. Our own relay is still
required for scoped tickets, lease state and Work integration.

### 12.6 Package and version facts

- Debian bookworm ships `x11vnc 0.9.16-9`, which is **fixed** for
  CVE-2020-29074. Pin at least that version; the runtime stage is
  `debian:bookworm-slim`, so `apt-get install x11vnc` picks it up.
- Adding x11vnc changes the browser image digest and therefore needs an upstream
  release or a sidecar; it does not affect the harness image.
- noVNC `@novnc/novnc` is 1.7.0, MPL-2.0. Ship its static assets or the package.
  Do not depend on the stale npm `websockify` 0.7.1; the Python websockify is
  the maintained server, and our relay replaces it anyway.

### 12.7 Upgrade-header check

A local Bun check (`new Request(req)` and `new Request(req, undefined)`) preserved
`Upgrade: websocket` and `Connection: Upgrade`, so the
`authorizedControlPort` wrapper in `src/conversation/runtime.ts` is likely
compatible with the documented forwarding shape. Workerd may differ; the hosted
spike must prove the upgrade end to end before H1 is committed.

### 12.8 Environment note

This workstation has no Docker, podman, Xvfb or x11vnc, so no local empirical
run was possible. P0 must run on a Linux amd64 host with Docker — the image
workflow runner or a disposable VM.

## 13. Sources

**Local**

- `crab-browser` at `71d335ec`: `rust/crab-headless/{INTEGRATION.md,README.md,
  Dockerfile,entrypoint.sh,install.sh,VM.md}`, `rust/crab-headless/src/{main.rs,
  tcp.rs}`, `rust/crab-browser-core/src/cdp.rs`, `AGENT-SURFACE.md`,
  `INTERACTION-SURFACE.md`, `MASTER-PLAN.md`.
- This repo: `docs/roadmap.md` §5.7.6/§5.7.7, `docs/runbooks/agent-browser.md`,
  `docs/harness-toolchain.md`, `src/browser-attachment.ts`,
  `src/browser-host.ts`, `src/conversation/runtime.ts`, `src/events.ts`,
  `Dockerfile`, `entrypoint.sh`.

**Protocol and server**

- RFC 6143 (RFB 3.8): <https://www.rfc-editor.org/rfc/rfc6143.txt>
- Living RFB spec: <https://github.com/rfbproto/rfbproto/blob/master/rfbproto.rst>
- x11vnc man page: <https://github.com/LibVNC/x11vnc/blob/master/x11vnc.1>
- x11vnc `connections.c`, `cleanup.c`, `inet.c`, `remote.c`, `options.c`:
  <https://github.com/LibVNC/x11vnc>
- LibVNCServer `rfbserver.c`: <https://github.com/LibVNC/libvncserver>
- TigerVNC `x0vncserver`/`Xvnc`: <https://github.com/TigerVNC/tigervnc>
- noVNC: <https://github.com/novnc/noVNC> (`core/rfb.js`, `core/websock.js`,
  `docs/API.md`, `docs/EMBEDDING.md`)
- websockify: <https://github.com/novnc/websockify> (`docs/websockify.1`,
  `docs/latency_results.txt`)
- Chromium Ozone overview:
  <https://github.com/chromium/chromium/blob/main/docs/ozone_overview.md>

**Cloudflare**

- DO WebSockets: <https://developers.cloudflare.com/durable-objects/best-practices/websockets/>
- DO lifecycle/hibernation: <https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/>
- DO Container API: <https://developers.cloudflare.com/containers/api/durable-object-container/>
- WebSocket-to-container example: <https://developers.cloudflare.com/containers/examples/websocket/>
- Bidirectional gRPC/raw TCP: <https://developers.cloudflare.com/containers/examples/bidirectional-grpc/>
- Inbound TCP changelog: <https://developers.cloudflare.com/changelog/post/2026-11-19-inbound-tcp/>
- Workers TCP sockets: <https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/>
- Workers WebSockets: <https://developers.cloudflare.com/workers/runtime-apis/websockets/>
- Workers limits: <https://developers.cloudflare.com/workers/platform/limits/>
- DO limits: <https://developers.cloudflare.com/durable-objects/platform/limits/>
- DO pricing: <https://developers.cloudflare.com/durable-objects/platform/pricing/>
- Containers scaling/routing: <https://developers.cloudflare.com/containers/configuration/scaling-and-routing/>
- Containers pricing: <https://developers.cloudflare.com/containers/platform/pricing/>
- Workers + Access: <https://developers.cloudflare.com/workers/configuration/cloudflare-access/>
- Access service tokens: <https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/>
- Cloudflare Tunnel VNC guide: <https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/use-cases/vnc-browser-rendering/>
- Agents WS auth: <https://developers.cloudflare.com/agents/runtime/routing/authentication/>

**Prior art**

- Browserbase live view: <https://docs.browserbase.com/platform/browser/observability/session-live-view>
- Browserbase recordings: <https://browserbase.com/blog/session-recordings>
- Steel live view: <https://steel.dev/docs/observability/live-view>
- Steel hand control to a human: <https://steel.dev/docs/observability/hand-control-to-a-human>
- Hyperbrowser live view: <https://hyperbrowser.ai/docs/sessions/live-view>
- Kernel live view: <https://kernel.sh/docs/browsers/live-view>
- Anchor live view: <https://docs.anchorbrowser.io/advanced/browser-live-view>
- Anchor scoped tokens: <https://docs.anchorbrowser.io/advanced/scoped-access-tokens>
- GoVNC: <https://github.com/anchorbrowser/govnc>
- Browserless live URL: <https://docs.browserless.io/api-reference/cdp-extensions#browserlessliveurl>
- Browserless hybrid automation: <https://docs.browserless.io/baas/monitor-sessions/hybrid-automation>
- Skyvern browser sessions: <https://skyvern.com/docs/developers/optimization/browser-sessions>
- Skyvern VNC issue: <https://github.com/Skyvern-AI/skyvern/issues/4392>
- Selenium Docker: <https://github.com/SeleniumHQ/docker-selenium>
- CDP Page domain: <https://chromedevtools.github.io/devtools-protocol/tot/Page/>

**Deeper pass**

- KasmVNC docs: <https://docs.kasmvnc.com/docs/serverside>,
  <https://docs.kasmvnc.com/docs/developer_api>
- KasmVNC README (breaks RFB): <https://github.com/kasmtech/KasmVNC>
- KasmVNC's noVNC fork: <https://github.com/kasmtech/noVNC>
- noVNC dead keys: <https://github.com/novnc/noVNC/issues/350>
- noVNC non-BMP/IME: <https://github.com/novnc/noVNC/issues/2096>
- noVNC npm package: <https://www.npmjs.com/package/@novnc/novnc>
- TigerVNC x0vncserver man page: <https://tigervnc.org/doc/x0vncserver.html>
- x11vnc clipboard flags: <https://manpages.debian.org/testing/x11vnc/x11vnc.1.en.html>
- Debian x11vnc security tracker: <https://security-tracker.debian.org/tracker/source-package/x11vnc>
- Kleppmann, fencing tokens:
  <https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html>
- Cloudflare browser-rendered terminal:
  <https://developers.cloudflare.com/cloudflare-one/access-controls/applications/non-http/browser-rendering>
- Cloudflare browser-rendered VNC:
  <https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/use-cases/vnc-browser-rendering/>

**Security**

- CVE-2026-32064 (OpenClaw x11vnc no-auth): <https://github.com/openclaw/openclaw/security/advisories/GHSA-25gx-x37c-7pph>
- CVE-2020-29074 (x11vnc shm): <https://services.nvd.nist.gov/rest/json/cves/2.0?keywordSearch=x11vnc>
- CVE-2026-34352 (TigerVNC x0vncserver): <https://github.com/TigerVNC/tigervnc/issues/2079>
- CISA AA25-343A: <https://www.cisa.gov/news-events/cybersecurity-advisories/aa25-343a>
- Forescout VNC/RDP exposure: <https://forescout.com/blog/rdp-security-cps-threats-spark-need-for-secure-remote-access>
- RFC 9700 (OAuth BCP, query tokens): <https://www.rfc-editor.org/rfc/rfc9700.txt>
