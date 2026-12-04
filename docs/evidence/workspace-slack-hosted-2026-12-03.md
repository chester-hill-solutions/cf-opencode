# Hosted Slack checks, December 3, 2026

The operator authorized the private `#code-chat` in Team Nate for synthetic
checks through the installed OpenCode app. The active `cf-opencode` Worker
version was `703b6b9b-21ec-4c6d-9d31-c7e60d8a8154`. The deployed module SHA-256
was `e6d1dc8668d423ab1a549a740659a08126d75f59a457d9af35dbfc98b6c407ea`.
The deployment metadata did not identify a source commit. The team used the
existing Slack app and routing without deploying a Worker or editing Slack
app settings.

## Approval via Slack

1. The synthetic root message received Slack's eyes reaction and one matching
   `printf` marker. A follow-up requested one benign `node -e` command that
   printed a different marker. Slack showed its permission card.
2. Work MCP read permission `per_23e5dbf070018lqW6JU9nuBN5Z` on turn
   `turn_8fb81f92-04f8-43c6-9081-4b57eafe1e30`, session
   `ses_dc1a301a6ffej6qexX65RBlYcg`. Before the click, Work reported approval
   attention and held accounting.
3. A real **Approve once** click in Slack updated the original card in place to
   **Approved once** and removed the buttons. The edit remained visible after
   closing and reopening the thread. Slack displayed the command output once.
4. Work independently reported zero pending questions and the same turn and
   session completed with settled accounting. Work retained the marker that
   appeared in Slack.

The live run reopened the Slack thread and made a fresh Work read. The
separate [hosted restart rehearsal](#hosted-controller-restart-and-signed-callback-replay)
exercised the controller reset and callback replay.

[Thread](https://teamnatelib.slack.com/archives/C0CFT4X2NQG/p1796342579681919) ·
[Updated card](https://teamnatelib.slack.com/archives/C0CFT4X2NQG/p1796342661270699) ·
[Terminal reply](https://teamnatelib.slack.com/archives/C0CFT4X2NQG/p1796342702195629)

## Oversized final reply and queued successor

The existing bot ran a bounded synthetic CSV-generation prompt using
`opencode/deepseek-v4.1-flash#default`. While the original turn ran, Slack
put one follow-up in queue position 1. Slack later posted one oversized-reply
notice in the thread, followed four seconds later by the queued turn's exact
marker. Cloudflare telemetry for the same synthetic session recorded the
oversized turn settling at 7:11:14 p.m. ET, the successor starting at
7:11:16 p.m. and settling at 7:11:19 p.m. The hosted deployment's fallback branch
is above 96 KiB.

The prompt requested about 132 KB. The exact size and hash of the generated
reply await an authenticated Work read of the original turn. The byte-exact
98,304/98,305 boundary, Work retention comparison and release retry were
verified with local synthetic data.

[Reply-size prompt](https://teamnatelib.slack.com/archives/C0CFT4X2NQG/p1796342832755899) ·
[Queue receipt](https://teamnatelib.slack.com/archives/C0CFT4X2NQG/p1796342882939049) ·
[Oversized fallback](https://teamnatelib.slack.com/archives/C0CFT4X2NQG/p1796343075085139) ·
[Queued reply](https://teamnatelib.slack.com/archives/C0CFT4X2NQG/p1796343079839889)

## Hosted controller restart and signed callback replay

Disposable Worker version `ad668104-2945-4ac4-8d06-4b8f1cb39bd8` ran the
`611f092` Worker code and a real OpenCode container. The fixture used its own
Slack signing secret and captured Slack Web API calls. The restart changed
the controller boot ID during a pending shell approval. The original turn,
session, request, reservation and OpenCode generation matched after recovery.

The signed approval reached the normal Slack handler. It edited the original
fixture card once, removed its buttons and completed the original Work turn.
The exact same signed request received a transport acknowledgement on replay
and produced no additional decision or card edit. One final Markdown post
matched the retained Work reply. Usage settled with zero dollars held or
spent. The earlier live Slack UI check and this synthetic-transport restart
exercise used separate turns.

The test conversation was deleted and its runtime stopped. Cloudflare confirmed
that the disposable Worker, container application and checkpoint bucket were
removed. The generated local credentials were deleted.

## Production Markdown rollout

[PR #216](https://github.com/chester-hill-solutions/cf-opencode/pull/216) merged
as `ec1c14f`. The exact PR head and merged branch passed CI and native container
smoke. The compatibility version `ebc77e2f` can read both outbox formats and
starts with legacy writes. Cloudflare activated scoped version `0a6866a3` with
the same code, container image, namespaces and bindings, plus the test-channel
Markdown setting. The existing Slack app and its callback URLs still serve
the channel.

The short production reply rendered a native heading, link and code block.
Slack cleared the original approval buttons in place. The longer reply crossed
the former 96 KiB limit and posted 35 Markdown messages. The Slack UI readback
covered all 1,250 numbered rows in order and the end marker. Work retained the
exact 132,544-byte UTF-8 reply with SHA-256
`152126c5561b552e8480eeea94b7dd2d8116bad3142ae6ffd28eb40c36665c02` and settled
the original turn. The position-1 follow-up started after the original
settlement and delivered its reply once.

A separate production turn generated a 278,418-byte UTF-8 reply above the
256 KiB Markdown delivery envelope. Slack updated the real approval card in
place and sent one Work notice with no reply rows posted. Work settled the
original turn and retained all 1,160 numbered rows in order and the terminal
marker. The retained SHA-256 was
`e55715b085d2c3fa673fdc9f48fde3e719e7a7bea2eff52d1faf09dc834c882a`.

After the scoped checks passed, Cloudflare sent 100% of traffic to global
Markdown version `c8e72fd5-005b-4fdb-80e7-71b1502c3f5d`, deployment
`447e93e1-4088-4595-934b-dd7ddf4946fd`, at 8:43:21 p.m. ET. The module,
container image, namespaces, routing and existing bindings matched the scoped
deployment. The Worker health check returned HTTP 200. Operators can revert
the write flag on compatible code while queued Markdown segments drain.
The installed Slack bot acknowledged a fresh follow-up and rendered a native
level-two heading and its marker in the same thread after global activation.

[Exact PR CI](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47238722750) ·
[Exact main CI](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47239918656) ·
[Short formatted reply](https://teamnatelib.slack.com/archives/C0CFT4X2NQG/p1796346707247329) ·
[First long segment](https://teamnatelib.slack.com/archives/C0CFT4X2NQG/p1796347093652849) ·
[Final long segment](https://teamnatelib.slack.com/archives/C0CFT4X2NQG/p1796347104580349) ·
[Queued follow-up reply](https://teamnatelib.slack.com/archives/C0CFT4X2NQG/p1796347104676659) ·
[Above-envelope approval](https://teamnatelib.slack.com/archives/C0CFT4X2NQG/p1796347344300759) ·
[Above-envelope Work notice](https://teamnatelib.slack.com/archives/C0CFT4X2NQG/p1796348020303759) ·
[Global rollout smoke](https://teamnatelib.slack.com/archives/C0CFT4X2NQG/p1796348724600439)
