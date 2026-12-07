# Hosted CLI-to-Work recovery, December 3, 2026

An isolated Cloudflare Worker ran the `ec1c14f` product source and a separate
rehearsal entry point. Worker version `c1c7ded0-f2ee-4da9-b651-d314110afd56`
served 100% of deployment `9f49f9d9-c7a2-4aaa-95d7-8fc70dac5c58` with the
pinned native amd64 image `sha256:6a9a4c9e6953e0f8387c354706fd2fb3b46e49eb368528b4ecdc508a6c3a619a`.
The fixture used dedicated credentials and resources. The test supplied a
deterministic issue lookup to the canonical CLI and generated replay-log activity
through the isolated fixture. Chrome, the native OpenCode runtime, and the Work
HTTP, SSE and MCP surfaces ran the hosted product paths.

1. `submit --issue` returned `turn_46342961-b44b-49f2-8f5f-39380fd35ed2`.
   `link` verified the receipt and Chrome opened that exact turn. The runtime
   produced the initial reply and requested one benign shell approval.
2. With the approval held, the fixture restarted the controller. The boot ID
   changed and the original turn, OpenCode session, runtime generation,
   approval and usage reservation survived. Chrome resumed from cursor 2 and
   replayed event 3.
3. The fixture advanced the hosted replay log. Chrome's stale cursor 3 fell
   behind the oldest retained event at 5. The server issued a reset and Chrome
   fetched the exact-turn reply snapshot at cursor 204.
4. Questions polling recorded four temporary HTTP 503 responses after the
   restart. Work kept the approval visible and disabled its controls while it
   displayed **Questions are temporarily unavailable.** Clicking **Refresh
   questions** returned HTTP 200 and restored the controls. Chrome sent the
   original request's scoped **Allow once** decision and received HTTP 204.
   Wrong-turn and duplicate decisions returned HTTP 409.
5. Public SSE delivered the final marker at cursor 205 and one settlement at
   206. Chrome, the retention endpoint and separately authorized MCP returned
   the same `NEXT3_A4047EFC_FINAL` reply. Same-key retries while pending and
   after completion returned the original turn. The successful run ended with
   one settled turn, zero pending questions, and $0 held or spent.

A separate local CLI check resolved the existing public synthetic GitHub
issue through real `gh issue view` and verified its title, body, canonical
URL and submission key at a loopback receiver. It generated an exact-turn
link after reading the fixture receipt. [Issue #147](https://github.com/chester-hill-solutions/cf-opencode/issues/147).

The test conversation was deleted after accounting settled and its history
was confirmed empty. Cloudflare listings confirmed removal of the Worker,
container application and empty checkpoint bucket. The stage health URL then
returned HTTP 404, and the local copy of the staging credentials was removed.
