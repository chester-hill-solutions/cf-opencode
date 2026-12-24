# Terminal-Bench matched harness comparison, 2026-12-24

**Status: completed 24-trial paired matrix.** Protocol:
[bench/terminal-bench/PROTOCOL-2026-12-23.md](../../bench/terminal-bench/PROTOCOL-2026-12-23.md).

## Result

All 24 valid trials were accepted by Harbor's task verifier: **Aboiteau 12/12,
bare OpenCode 2.6.4 server 12/12**. No pass/fail separation on this task set.

| Arm | Accepted | Total reported cost | Cost/accepted | Input tokens | Cache tokens | Output tokens | Agent exec mean / median |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Aboiteau | 12/12 | $0.046679 | $0.003890 | 940,323 | 798,848 | 15,973 | 48.55 s / 33.45 s |
| OpenCode 2.6.4 bare | 12/12 | $0.045447 | $0.003787 | 804,276 | 667,392 | 14,236 | 52.09 s / 34.25 s |

Differences: Aboiteau used **+136,047 input tokens (+16.9%)**, **+1,737 output
tokens (+12.2%)**, and **$0.001232 more reported cost (+2.7%)** overall. Agent
execution time was slightly lower on Aboiteau in the mean/median but varied
substantially run-to-run (15.1–172.9 s vs 11.3–151.5 s); there is no clean
latency claim.

## Per-task means (3 repetitions each)

| Task | Aboiteau accepted/cost/exec | Bare accepted/cost/exec |
| --- | --- | --- |
| fix-git | 3/3 · $0.001834 · 22.4 s | 3/3 · $0.001886 · 32.0 s |
| log-summary-date-ranges | 3/3 · $0.002991 · 17.3 s | 3/3 · $0.002771 · 18.0 s |
| regex-log | 3/3 · $0.006620 · 102.3 s | 3/3 · $0.006865 · 105.1 s |
| sqlite-db-truncate | 3/3 · $0.004114 · 52.2 s | 3/3 · $0.003626 · 53.2 s |

Paired per-task cost direction was mixed (Aboiteau lower on fix-git, regex-log,
one log repetition; higher on sqlite-db-truncate and other log repetitions).
The only consistent effect is modestly higher token use for Aboiteau on this
ceiling dataset.

## Protocol and conditions

- 4 tasks × 3 repetitions × 2 arms = 24 trials, predeclared in the protocol;
  arm order alternated by repetition (Aboiteau→bare, bare→Aboiteau,
  Aboiteau→bare). Task-default verifier scoring; 360 s agent deadline.
- Single-variable contrast: `aboiteau:bench-app-mount` (control server, Stow,
  OpenCode 2.6.4 server, product permissions, accounting policy, startup brief
  and repository-inspection plugins) vs `aboiteau:bench-bare` (identical image,
  control server, Stow, permissions, accounting policy, model, limits, timeout
  and workspace mapping; `inspection` forced `false`, so those two plugins are
  not loaded).
- Model: `opencode/deepseek-v4.1-flash` via the active OpenCode Console OAuth
  account at `https://opencode.ai/inference/openai/v1`; context 131072 / output
  16384. Model-only direct-ask control is the no-tool floor (it cannot edit task
  files); see raw rows.
- Earlier provider attempts were discarded, not pooled: SubQ ran out of credits
  (HTTP 402) and OpenRouter ran out of credits (HTTP 402) before completing a
  matrix. No partial provider-error rows are included above.
- Task selection is the compatible-workspace subset (inputs/outputs under `/app`
  and standard git/Python/shell tools in the Aboiteau image). This is a small
  ceiling sample, not a full Terminal-Bench score or a general harness verdict.

## Interpretation

On this compatible, relatively easy task set, Aboiteau's model-visible harness
layers (startup brief + repository-inspection plugin) did **not** change task
success; they added roughly 17% more input tokens and ~3% more reported cost
without a measurable success gain. This does not rule out value on harder or
long-horizon tasks, or in durability/authority/fault recovery (the R0-23 matrix),
which this benchmark does not exercise. A harder task set with non-ceiling
scores is needed to measure any success-rate benefit.

- **Model-only control** (one run per task): 0/4 accepted, no exceptions; it cannot
  edit task files, so this is the expected no-tool floor, not a matched harness
  comparison.

Raw per-trial rows: [terminal-bench-harness-2026-12-24.json](terminal-bench-harness-2026-12-24.json).
