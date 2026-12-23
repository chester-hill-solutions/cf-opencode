# Terminal-Bench first comparison, 2026-12-23

**Status: first two-arm subset, not a completed #1101 three-arm result.**
Aboiteau has no Terminal-Bench adapter yet and was not scored. Three
Terminal-Bench 2.0 tasks were frozen before the scored runs:

| Task | Checksum |
| --- | --- |
| fix-git | `7fa0a681f751d73f290d862522a82a5e448fa529834987ee1b80e5665c51aa7e` |
| overfull-hbox | `96c3365a4d527007766a44afa802cd19d8601eb13b458cf4e7a2c1dce8058cb7` |
| nginx-request-logging | `86a8bd681301002456da831adfae62fa7a538e8187d654e11335e92b81b0c2b3` |

## Results

| Arm | Task | Reward | Exception | Input tokens | Cache tokens | Output tokens | Agent exec s | Reported cost USD |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| model-only | fix-git | 0.0 | — | 134 | 0 | 2,037 | 27.5 | — |
| model-only | overfull-hbox | 0.0 | — | 179 | 0 | 413 | 7.1 | — |
| model-only | nginx-request-logging | 0.0 | — | 541 | 512 | 14,376 | 181.1 | — |
| opencode | fix-git | **1.0** | — | 81,066 | 73,600 | 1,235 | 192.9 | 0.0023546 |
| opencode | overfull-hbox | 0.0 | AgentTimeoutError (750 s) | 14,989 | 9,088 | 151 | 750.1 | 0.00076048 |
| opencode | nginx-request-logging | 0.0 | AgentTimeoutError (900 s) | 7,770 | 1,792 | 144 | 900.0 | 0.00069722 |
| opencode (sequential retry) | nginx-request-logging | 0.0 | AgentTimeoutError (900 s) | 7,770 | 1,792 | 124 | 900.0 | 0.00074622 |

- **Model-only:** 0/3 accepted, no exceptions. Direct chat-completions asks
  cannot edit the task container, so reward 0 is expected; this is the control,
  not a matched tool-capability comparison.
- **OpenCode:** 1/3 tasks accepted (`fix-git`); the other two stalled after tool
  calls while waiting for the next model step and hit task-default agent
  timeouts. Sequential retry of `nginx-request-logging` stalled at the same point.
  Reported inference cost across the three initial attempts was **$0.0038123**
  (with the retry, **$0.00455852**); `fix-git` alone was **$0.0023546**.
- **Aboiteau:** not run. Its stock workspace is not a Terminal-Bench task environment;
  an adapter is still needed.

## Conditions

- Harbor `0.31.0`; dataset `terminal-bench@2.0` pinned at task commit
  `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`; one sample per task; task-default
  timeouts; no per-task hints or prompt tuning.
- Model `subq-savant-1.4` at `https://api.subq.ai/v1` (chat completions).
  OpenCode 1.18.33 used the custom provider name `subq`; the `openai` provider
  alias with a custom compatible endpoint failed with
  `Z.responses is not a function`.
- Docker 24.0.6 on Apple Silicon macOS runs amd64 task images under emulation.
  OpenCode first-time agent setup (apt `nodejs`/`npm` + `npm i -g
  opencode-ai@1.18.33`) took 331–450 s per trial, so agent setup used Harbor's
  4x timeout multiplier; this setup cost is not included in agent execution time.
- Only OpenCode-reported inference cost is recorded. SubQ published rates and
  actual invoices were not reconciled; model-only cost is unknown. Setup,
  compute, storage and operator time are excluded.

## Preliminary failures (not part of the scored set)

- Model-only with the local OpenAI key failed before scoring with
  `insufficient_quota`; the working local provider was SubQ.
- OpenCode with `-m openai/subq-savant-1.4` failed on the `openai` provider
  alias; switching the provider name to `subq` fixed it.

Raw per-trial summary: [terminal-bench-2026-12-23.json](terminal-bench-2026-12-23.json).
Adapters and rerun commands: [bench/terminal-bench](../../bench/terminal-bench/README.md).
