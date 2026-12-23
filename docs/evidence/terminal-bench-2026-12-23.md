# Terminal-Bench first comparison, 2026-12-23

**Status: first compatible-task sample; not a completed three-arm comparison.**
Aboiteau's real container runtime was driven through a local adapter for four
compatible tasks; the matched OpenCode baseline completed `fix-git` and its
three-task rerun failed during setup when the host disk filled.

## Harness comparison

Matched model `subq-savant-1.4`, Terminal-Bench 2.0 task commit
`69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`.

| Arm | Task | Reward | Agent exec s | Tools | Input tokens | Cache tokens | Output tokens | Reported cost USD |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Aboiteau | fix-git | **1.0** | 85.8 | 10 | 100,717 | 88,192 | 1,624 | 0.00425792 |
| OpenCode 1.18.33 | fix-git | **1.0** | 192.9 | — | 81,066 | 73,600 | 1,235 | 0.0023546 |
| Aboiteau | regex-log | **1.0** | 88.8 | 3 | 34,486 | 23,680 | 1,980 | 0.0063569 |
| Aboiteau | sqlite-db-truncate | **1.0** | 109.1 | 5 | 61,296 | 50,560 | 1,501 | 0.0078512 |
| Aboiteau | log-summary-date-ranges | **1.0** | 25.8 | 4 | 59,451 | 45,824 | 969 | 0.00254844 |
| OpenCode 1.18.33 | regex-log | — | setup failed | — | — | — | — | — |
| OpenCode 1.18.33 | sqlite-db-truncate | — | environment failed | — | — | — | — | — |
| OpenCode 1.18.33 | log-summary-date-ranges | — | setup failed | — | — | — | — | — |

- **Aboiteau** accepted 4/4 compatible tasks (`fix-git`, `regex-log`,
  `sqlite-db-truncate`, `log-summary-date-ranges`), each verified by Harbor's
  task verifier. Its adapter ran the real Aboiteau container (control server,
  Stow workspace, OpenCode 2.6.4, startup brief plugin, product permissions)
  with a local driver in place of the Worker/Durable Object admission layer.
- **OpenCode baseline** accepted the matched `fix-git` task. The three-task
  rerun failed during agent image setup or Docker environment startup because
  the host disk filled (`NonZeroAgentExitCodeError` during npm setup and
  Docker read-only filesystem errors); those rows are not model or harness
  failures. They need rerunning when disk is clear.
- On the one matched task, Aboiteau was faster in agent execution on this host
  (85.8 s vs 192.9 s) but its reported inference cost was higher ($0.00426 vs
  $0.00235). The timing mixes native arm64 Aboiteau with emulated amd64 OpenCode
  and is not a clean latency comparison.
- This sample does not yet quantify a harness win/loss on the three additional
  tasks because the matched baseline rows are missing.

## Earlier control run

The initial three-task set (`fix-git`, `overfull-hbox`,
`nginx-request-logging`) compared model-only and OpenCode 1.18.33. Tasks were
frozen before the scored runs; task checksums and raw rows are in the JSON.

| Arm | Task | Reward | Exception | Input tokens | Cache tokens | Output tokens | Agent exec s | Reported cost USD |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| model-only | fix-git | 0.0 | — | 134 | 0 | 2,037 | 27.5 | — |
| model-only | overfull-hbox | 0.0 | — | 179 | 0 | 413 | 7.1 | — |
| model-only | nginx-request-logging | 0.0 | — | 541 | 512 | 14,376 | 181.1 | — |
| opencode | fix-git | **1.0** | — | 81,066 | 73,600 | 1,235 | 192.9 | 0.0023546 |
| opencode | overfull-hbox | 0.0 | AgentTimeoutError (750 s) | 14,989 | 9,088 | 151 | 750.1 | 0.00076048 |
| opencode | nginx-request-logging | 0.0 | AgentTimeoutError (900 s) | 7,770 | 1,792 | 144 | 900.0 | 0.00069722 |
| opencode (sequential retry) | nginx-request-logging | 0.0 | AgentTimeoutError (900 s) | 7,770 | 1,792 | 124 | 900.0 | 0.00074622 |

- Model-only accepted 0/3 with no exceptions; it cannot edit the task container,
  so reward 0 is expected and is a raw-model control, not a tool-capability match.
- OpenCode accepted 1/3; the other two stalled after tool calls and hit
  task-default agent timeouts. The sequential nginx retry also timed out.

## Conditions and limits

- Harbor `0.31.0`; dataset `terminal-bench@2.0` pinned at task commit
  `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`; one sample per task; task-default
  timeouts; no per-task hints or prompt tuning.
- Model `subq-savant-1.4` at `https://api.subq.ai/v1` (chat completions).
  OpenCode 1.18.33 uses custom provider `subq`; `openai` provider with a custom
  compatible endpoint failed with `Z.responses is not a function`.
- Aboiteau image built from repo commit `886fa6d9` with image
  `@opencode/server@2.6.4`; benchmark-only `aboiteau:bench-app-mount` derives
  from it to move runtime files out of `/app` so `/app` can alias the Stow
  `/workspace`. The adapter maps task `/app` inputs into `/workspace` and
  symlinks `/app -> /workspace`; it grants shell `*` and `/app/**`
  read/edit to avoid human permission prompts while retaining product hard
  denies. Only `/app`-local compatible tasks using Aboiteau-image tools were
  attempted; TeX/nginx/compiler/browser-dependent tasks were skipped.
- Aboiteau initial 4,096-output-token config caused reasoning-only failures and
  840 s timeouts (raw rows retained: regex-log reward 0 outcome failed with
  output 0 / reasoning 12,288; three 840 s timeouts; filter-js environment
  start timed out at 864 s). Raising output to 16,384 fixed the three tasks;
  `fix-git` passed before the change. OpenCode matched runs use the same
  16,384 cap. This is a disclosed configuration correction, not a hidden rerun.
- On arm64 macOS the amd64 task images run under emulation; OpenCode first-time
  setup took 395–450 s and used Harbor's 4x setup timeout multiplier. Aboiteau
  runs native arm64. Reported cost is OpenCode-reported inference usage; SubQ
  published rates and actual invoices were not reconciled; model-only cost is
  unknown; setup/compute/operator time is excluded.

## Preliminary failures (not scored)

- Model-only with local OpenAI key: `insufficient_quota`.
- OpenCode with `-m openai/subq-savant-1.4`: `Z.responses is not a function`.
- Host disk filled during the matched OpenCode three-task run; the environment
  returned read-only filesystem errors and npm setup failures.

Raw per-trial rows: [terminal-bench-2026-12-23.json](terminal-bench-2026-12-23.json).
Adapters and rerun commands: [bench/terminal-bench](../../bench/terminal-bench/README.md).
