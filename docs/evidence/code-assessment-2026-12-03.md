# December 3 code assessment

The assessed checkout had a container startup blocker and two verified gaps in
repository recovery and checks. The [roadmap](../roadmap.md#current-product-sequence)
owns work and gate status. Follow-up results are recorded under
[remediation verification](#remediation-verification).

## Scope and local checks

The assessment used `b843e4a` with the existing tracked and untracked
working-tree changes. Source, configuration and test assertions established
product behavior. Product docs and earlier receipts were excluded during
discovery and consulted later to reconcile the plan. Tests used disposable
fixtures on macOS arm64, with Bun 1.4.4, Node 26.3.1, Vitest 4.1.12 and Git
2.40.1. Suite runtimes are elapsed test times.

| Command | Result |
|---|---|
| `bun --no-env-file run test` | 987 core, tooling and qualification tests across 133 files in 65.11 s. The nested OpenCode suite passed 37 tests across 7 files in 4.17 s. Both had zero failures. |
| `bun --no-env-file run test:workers --maxWorkers=4` | 776 passed, one Slack lost-ack assertion failed and two `recycle-image` teardown errors occurred. An isolated `--maxWorkers=1` rerun of both files passed all 11 tests. |
| `bun --no-env-file run test:workers --maxWorkers=2 --silent=passed-only` | 777 passed across 115 files in 115.05 s. |
| `node --test bench/hybrid/storage/workspace-release.test.mjs` | Seven in-memory Stow writer-release fixture tests passed, including replay after reopening storage and rejection of a stale owner. |
| Typecheck, config parity, UI build, client bundle scan, quality ratchets and provider-egress preflight | Each passed as a separate command. The bundle scan covered four JavaScript assets. The provider-egress preflight generated types and bundled a qualification Worker in dry-run mode. |

The first restricted test runs could not bind local listeners. The results
above used a temporary home, synthetic credentials and local socket access.
Native amd64 smoke, the currently pinned registry image, live provider/model
effectiveness, deployed Slack/GitHub/browser behavior, production latency and
cost were unmeasured. The passing suites establish local fixture behavior.

## E22 — Image startup

Stage the `/app` sources selected by the Dockerfile's `COPY` directives in a
temporary directory. From that directory, run
`bun --no-env-file --no-install control-server.ts --non-git-workspace-fingerprint <empty-directory>`.
The process exited `1` before the fingerprint command and reported
`Cannot find module './workspace-composite' from '…/app/control-server.ts'`.
Adding `workspace-composite.ts` to the same staged layout made the command
return a fingerprint and exit `0`. The main container entrypoint imports the
same module graph. The existing preflight test stages the composite module in
its own fixture, so it can pass despite the Dockerfile omission.
[Dockerfile file list](../../Dockerfile#L59-L89) ·
[Entrypoint](../../entrypoint.sh#L34) ·
[Control import](../../control-server.ts#L79-L80) ·
[Preflight fixture](../../tests/control-preflight.test.ts#L14-L26).

## E23 — Cold restore readiness

Run `ConversationReadiness.prepare()` with a synthetic bound workspace, valid
accounting configuration and injected container responses. Return a successful
regular-file archive restore, supply a verified-source payload at the checkpoint
port, and vary the source restore response. The `200` control and the `404`
and `409` failure cases all reached `/configure`, `/start` and `markVerified`.
The two failures logged `checkpoint.source.restore` with `status: unavailable`.
When Git-owned entries are required, an unavailable or refused source restore
can therefore leave an incomplete workspace eligible for new work.
[Source reconciliation](../../src/conversation/readiness.ts#L113-L121) ·
[Ready transition](../../src/conversation/readiness.ts#L374-L381) ·
[Composite fixture](../../tests/workspace-composite.test.ts#L168-L209).

## E24 — Exact-commit check export

Create a disposable Git repository on a bound working branch and commit
`source.txt`. Run `readWorkspaceCheckSnapshot` at the selected commit. The
reader accepted the exact commit. Commit a relative symlink `link` pointing to
`source.txt` and retry with that new commit as the expected head. The reader
rejected it with `WorkspaceCheckSnapshotError` before exporting a snapshot.
The tree parser accepts directories and regular-file modes and refuses Git's
`120000` symlink mode. A repository containing that link cannot reach the
existing check runner through this export path.
[Snapshot reader](../../workspace-check-snapshot.ts#L96-L100) ·
[Git mode parser](../../src/workspace-check-snapshot.ts#L62-L74) ·
[Check export route](../../src/conversation/workspace-checks.ts#L322-L337).

## Remediation verification

The fixes were applied to the working tree based on `b843e4a`. The packaged
control fixture failed before the Dockerfile change and passed after it. Local
Workers fixtures exercise missing checkpoint bytes, `404`, `409`, a checkout
at a different head, and malformed success responses. They verify that both
split and workspace-only restores keep readiness blocked, report the reason in
Work's turn response, and retry successfully after reconciliation succeeds.
The committed snapshot tests cover both regular files and supported relative
links, including refusal of escapes, missing targets and link chains.
[Control fixture](../../tests/control-preflight.test.ts) ·
[Cold restore fixture](../../test/workspace-repository.test.ts) ·
[Snapshot fixture](../../tests/workspace-check-snapshot.test.ts).

`VITEST_MAX_WORKERS=2 bun run ci:local` passed with 993 core and tooling
tests, 37 OpenCode runtime tests and 779 Workers tests across 115 files. The
seven Stow writer-release fixtures and three offline VM validation tests also
passed. The six VM tests that require a guest were skipped.

The native `linux/arm64` Docker run used the installed entrypoint in two fresh
conversation containers. It captured split archives from a synthetic checkout
with its committed link missing on disk, restored the workspace, confirmed it
was still cold, reconciled the link and restored state. The restored runtime
verified the repository binding and exported the exact commit through the
authenticated control route. The isolated checker read the link, verified the
binary bytes, executable mode and deletion, and returned exit `0` with matched
freshness before and after and confirmed cleanup.

| Artifact | Identity |
|---|---|
| Conversation image ID | `sha256:72a3fa66a676566adc886ac0962389a1260bffd89bc257dd9da506cfd32700c5` |
| Checker image ID | `sha256:d0e29822aa186ac59ff75482d32d5b84945fe1cc9ff3b43ff36864e1108c010c` |
| Workspace archive SHA-256 | `b1de210ed97ecc24b19d4d78aa75f1cd4ba374c036175a8993071d557fb43652` |
| State archive SHA-256 | `bbb85e55f72630b1e31fa657dbf53d6885712876b1eab82e8148990df126f12a` |
| Source patch SHA-256 | `ad9502bc8dc9d06cbd2d8f832b469d8fc7be944672986ab421a3f0e3c5302f23` |
| Selected commit and tree | `baa52054dea17a63f46ca04a58bbf66837d4ca09` · `9b5275c6d265e143ff60b1246df91a3be25e48f1` |
| Canonical snapshot SHA-256 | `6e8bcbf6cd598aa9f82feeccb1b9b63bfa3862c8a64d2cbeff40dcf5c49e85f9` |
| Local checker receipt | `ff7622b3-fcbd-4743-b448-672fae5d6f21` |

On the arm64 host, the emulated amd64 smoke build stopped during Bun 1.4.5
dependency installation with `SIGSEGV` (exit `139`). The frozen candidate was
subsequently verified on native amd64 in the private run below.

### Native qualification candidate

The native CI job now runs the composite round trip after the standard
container smoke. It uses the same conversation image, builds the checker from
the same checkout and retains the source, image, archive and check identities
as an Actions artifact. The real path conflict exposed a lost error type
between the restore subprocess and the control service. The subprocess now
retains conflict as HTTP 409, which gives Work the correct recovery reason.
[CI job](../../.github/workflows/ci.yml) ·
[Composite smoke](../../scripts/smoke-composite-workspace.ts).

Frozen candidate `d47364efc0cb4ec65a5075d728bce8f00ffa65bc` passed `ci:local`
with 1,809 tests and passed the new round trip on native arm64. The fixture
confirmed the 409 left the conflicting file untouched, retried from the saved
archive, and verified the restored
worktree and offline checker result on commit
`9676d3cd711c2af155412df974328d54b4bb31a3`, tree
`9b5275c6d265e143ff60b1246df91a3be25e48f1`. The checker receipt
`44d02501-0ac5-4432-a33c-178f57be22c6` recorded matched freshness before and
after. Local Docker reported 614,868,490 bytes for the arm64 conversation
image.

### Native amd64 qualification result

The private Actions job verified Linux x86_64 on the runner and Docker daemon,
reconstructed the frozen commit and tree, and passed the standard smoke with
the default 600,000,000-byte limit. A fresh container restored both archives.
Reconciliation returned HTTP 409 on the synthetic conflict and passed after a
clean retry. The offline checker verified the relative link, binary bytes,
executable mode and deletion, returned exit 0, and recorded matched freshness
before and after with confirmed cleanup.
[Private native job](https://github.com/chester-hill-solutions/aboiteau-private-qualification-20261123/actions/runs/47130308640/job/144337869142) ·
[Evidence artifact](https://github.com/chester-hill-solutions/aboiteau-private-qualification-20261123/actions/runs/47130308640/artifacts/15735038100).

| Artifact | Identity |
|---|---|
| Frozen source commit | `d47364efc0cb4ec65a5075d728bce8f00ffa65bc` |
| Frozen source tree | `e1a6838dc623b0a566e6459aebbcbf52e4e3cae3` |
| Conversation image ID | `sha256:54ff8348cf5648ec9b3ccab5f191e612acc364685ee06b3b287770eb5d998a99` |
| Conversation image size | 203,836,001 bytes |
| Checker image ID | `sha256:f365db6d7bc7a7258174578698aac9dd02f8fcfdd367a4f95c8167c7a295133e` |
| Workspace archive SHA-256 | `b229b8ea8edfc6330596dac445b5791319b087c303c6f9bc60415fdf6d766cdf` |
| State archive SHA-256 | `39931a28c657e0669e32e8b8475dcdffb4d3c33ac18686d0d58db66ebeee40dc` |
| Source patch SHA-256 | `10b06c5f694734e353b877b436028c0e2876f51ac14a80965911bc0091ad0c51` |
| Synthetic commit and tree | `ec04d176faa4b5d26973faa657dfed6a6d8718cc` · `9b5275c6d265e143ff60b1246df91a3be25e48f1` |
| Canonical snapshot SHA-256 | `906830aa47dbf888f5841aa6a5691971c978fa2fd4d4ec7d702c43de402f7195` |
| Checker receipt | `5cf52d99-b01c-4751-8272-e054b7712c1b` |

The first private run passed standard smoke and the size gate. The checker
refused the image before execution when Docker 29.4.2 negotiated API 1.54 and
omitted the empty `Config.Cmd` field. The passing run used Docker API 1.51 for
the checker on the same daemon. The field was present with a null value and
the frozen collector's image validation and isolation settings applied.
Support for the omitted field with API 1.52 and later remains open.
[First native job](https://github.com/chester-hill-solutions/aboiteau-private-qualification-20261123/actions/runs/47129381670/job/144334577990) ·
[Docker Engine API history](https://docs.docker.com/reference/api/engine/version-history/).

## Market context

The inferred best fit is an operator-managed engineering team with one trust
boundary. The assessment's subjective scores were **6/10 for feature set** and
**5/10 for market competitiveness**. Aboiteau's case rests on an operator's
need for OpenCode, conversation-scoped recovery, and explicit reviewed publication.
The shared deployment bearer limits per-user accountability through Work and
the CLI. Current identity work belongs to R1-5/6/8/9 and G1. The buyer comparison
informs R0-23/C0 alongside its existing matched-workload protocol. Demand and
cost per accepted task remain unmeasured.
[API authorization](../../src/index.ts#L165-L177) ·
[Comparative decision checkpoint](../roadmap.md#45-comparative-decision-checkpoint).

- GitHub Copilot offers managed resumable sandboxes, Slack intake and a
  GitHub-native review workflow on paid plans. Sandbox compute draws from
  Actions entitlement. [GitHub cloud release, October 28](https://github.blog/changelog/2026-10-28-work-from-anywhere-with-a-new-connected-copilot-cloud-experience/).
- OpenHands Teams offers self-hosted scheduled and event-driven workflows,
  model choice, RBAC and SSO at $500/month for 10 users.
  [OpenHands Teams launch, November 17](https://www.openhands.dev/blog/introducing-openhands-teams).
- Codex Cloud offers reusable managed environments and documents a default
  seven-day window for recovering saved VM state.
  [OpenAI Codex Cloud help, checked December 3](https://help.openai.com/en/articles/20001545-using-codex-cloud).
