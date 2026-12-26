# Start here

Aboiteau is a durable authority for delegated coding work. The harness is
[OpenCode](https://opencode.ai); the authority — admission, queue, approvals,
budget holds, settlement, credentials, review evidence and publication — is
this repository, and the execution substrate is replaceable.

**The question this codebase answers:** can a small team delegate work, close
its client, and recover the checked changes, decisions and costs from another
client?

## Receipts

Dated runs with the fixture, deployment and result recorded.

- **A turn survives a controller restart mid-approval.**
  [docs/evidence/workspace-cli-work-recovery-2026-12-03.md](docs/evidence/workspace-cli-work-recovery-2026-12-03.md)
  — controller restarted with an approval held; the original turn, OpenCode
  session, approval and usage reservation survived. A stale SSE cursor reset
  and Chrome, HTTP and MCP read the same settled reply. $0 held or spent.
- **An uncertain dispatch keeps its hold and settles once.**
  [docs/evidence/workspace-settlement-hosted-148-2026-12-03.json](docs/evidence/workspace-settlement-hosted-148-2026-12-03.json) ·
  [docs/evidence/hybrid-accounting-2026-12-02.json](docs/evidence/hybrid-accounting-2026-12-02.json)
  — a lost usage acknowledgement retains the reservation; one usage source,
  one reservation retirement, no automatic resend, budget restored.
- **Review and publication bind to the exact commit and tree.**
  [docs/evidence/workspace-revision-live-2026-11-23.md](docs/evidence/workspace-revision-live-2026-11-23.md) ·
  [src/conversation/workspace-publish.ts](src/conversation/workspace-publish.ts)
  — a revision pinned to a stale remote head is refused before dispatch with
  unchanged spend; a check matches only when both commit and tree match the
  observed head.
- **Credentials reach a provider through a fixed-host broker, never the agent.**
  [src/credential-broker.ts](src/credential-broker.ts) ·
  [tests/credential-broker.test.ts](tests/credential-broker.test.ts)
  — unknown hosts, absolute URLs, redirects and unlisted headers are refused
  before a credential is read.
- **Failure is reproduced before it is fixed.**
  [#673](https://github.com/chester-hill-solutions/cf-opencode/issues/673)
  is a live example: reproduction on a named commit, acceptance criteria, and
  the fix under review ([#682](https://github.com/chester-hill-solutions/cf-opencode/pull/682)).

## Not qualified yet

- No packaged standalone install. The portable host (clean Linux install,
  two-host conformance, offline export) is open:
  [#475](https://github.com/chester-hill-solutions/cf-opencode/issues/475),
  [#477](https://github.com/chester-hill-solutions/cf-opencode/issues/477),
  [#476](https://github.com/chester-hill-solutions/cf-opencode/issues/476).
- In trusted execution, workspace code can reach the provider credentials
  injected for its turn. The optional brokered provider channel is off by
  default.
- No live-provider effectiveness or cost benchmark exists. Model quality is
  whatever provider key you connect.

## Go deeper

- [README.md](README.md) — what the product is and is not, surfaces, HTTP/SSE API.
- [docs/roadmap.md](docs/roadmap.md) — the current order, evidence gates and what is deliberately not built.
