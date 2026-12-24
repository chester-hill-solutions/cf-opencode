# Terminal-Bench benchmark adapters (#1101)

Harbor adapters, frozen protocol and evidence for the Terminal-Bench comparison
in issue #1101. Separate from the frozen R0-23 comparison in `bench/comparison/`.

## Current result

Completed matched matrix:
[terminal-bench-harness-2026-12-24.md](../../docs/evidence/terminal-bench-harness-2026-12-24.md)
· [raw JSON](../../docs/evidence/terminal-bench-harness-2026-12-24.json) ·
[protocol](PROTOCOL-2026-12-23.md).

- 4 tasks × 3 reps × 2 arms = 24 trials, model `opencode/deepseek-v4.1-flash`
  via the active OpenCode Console OAuth endpoint.
- Aboiteau 12/12 accepted; bare OpenCode 2.6.4 server 12/12 accepted.
- Cost: Aboiteau $0.046679 vs bare $0.045447 (+2.7%); input tokens 940,323 vs
  804,276 (+16.9%); output 15,973 vs 14,236 (+12.2%).
- No pass/fail separation on this ceiling sample; no evidence of savings.
- Earlier SubQ/OpenRouter credit-failed runs and the exploratory OpenCode v1
  comparison are retained in `docs/evidence/terminal-bench-2026-12-23.*` only as
  preliminary history, not pooled with this matrix.

## Pins

| Input | Pin |
| --- | --- |
| Harbor | `0.31.0` (`uv tool install harbor`) |
| Dataset | `terminal-bench@2.0` (task commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`) |
| Model | `opencode/deepseek-v4.1-flash` at `https://opencode.ai/inference/openai/v1` (active OpenCode Console OAuth) |
| Model limits | context 131072 / output 16384; 360 s agent deadline |
| Tasks | `fix-git`, `regex-log`, `sqlite-db-truncate`, `log-summary-date-ranges` |
| Aboiteau runtime | repo commit `886fa6d9`; container image `aboiteau:bench-886fa6d9`; `@opencode/server@2.6.4` |
| Full arm image | `aboiteau:bench-app-mount` from `Dockerfile.aboiteau` |
| Bare arm image | `aboiteau:bench-bare` from `Dockerfile.aboiteau-bare` |

## Arms

- **`aboiteau:AboiteauAgent`** (`aboiteau:bench-app-mount`): real Aboiteau
  container runtime — control server, Stow workspace, OpenCode 2.6.4 server,
  product permissions, accounting policy, startup brief and
  repository-inspection plugins. A local runner stands in for Worker/DO
  admission/queue/budget; it maps the task `/app` tree into `/workspace` and
  symlinks `/app -> /workspace`.
- **`opencode_bare:OpenCodeServerBareAgent`** (`aboiteau:bench-bare`): identical
  image/control server/Stow/permissions/accounting/model/limits/timeout, with
  `inspection` forced `false` so the startup brief and repository-inspection
  plugins are not loaded. This is the single-variable harness ablation.
- **`model_only:ModelOnlyAgent`**: direct chat-completions ask with no tools or
  environment access; descriptive no-tool floor.
- **OpenCode 1.18.33 / CLI baseline** from the earlier exploratory run remains
  historical only; it confounded OpenCode major version and frontend.

## Build and run

Run from a checkout with `node_modules` installed (`bun install --frozen-lockfile`)
so the TypeScript runner resolves `@opencode/client`. Export the active OpenCode
OAuth access token into `MODEL_API_KEY` via
`opencode auth export opencode` (do not commit it), and set `PYTHONPATH` to this
directory.

```sh
export PATH="/Applications/Docker.app/Contents/Resources/bin:$PATH"
export PYTHONPATH="$PWD/bench/terminal-bench"

docker build -t aboiteau:bench-886fa6d9 .
docker build -f bench/terminal-bench/Dockerfile.aboiteau -t aboiteau:bench-app-mount .
docker build -f bench/terminal-bench/Dockerfile.aboiteau-bare -t aboiteau:bench-bare .

export MODEL_API_KEY=... # active OpenCode OAuth access token, never committed
export ABOITEAU_TURN_TIMEOUT_MS=360000
J=/path/to/persistent/jobs

# Full arm
ABOITEAU_IMAGE=aboiteau:bench-app-mount harbor run -d terminal-bench@2.0 \
  -i fix-git -i regex-log -i sqlite-db-truncate -i log-summary-date-ranges \
  -a aboiteau:AboiteauAgent -m opencode/deepseek-v4.1-flash -n 1 -o "$J" --job-name aboiteau -y

# Single-variable bare arm
ABOITEAU_IMAGE=aboiteau:bench-bare harbor run -d terminal-bench@2.0 \
  -i fix-git -i regex-log -i sqlite-db-truncate -i log-summary-date-ranges \
  -a opencode_bare:OpenCodeServerBareAgent -m opencode/deepseek-v4.1-flash -n 1 -o "$J" --job-name bare -y

# Model-only control
harbor run -d terminal-bench@2.0 \
  -i fix-git -i regex-log -i sqlite-db-truncate -i log-summary-date-ranges \
  -a model_only:ModelOnlyAgent -m opencode/deepseek-v4.1-flash \
  --base-url https://opencode.ai/inference/openai/v1 --api-key-name OPENAI_API_KEY \
  --api-format openai_chat_completions -n 1 -o "$J" --job-name model-only -y
```

`summarize.py <job-dir>...` extracts trial reward, exceptions, tokens, cost and
phase durations from Harbor job directories.

## Limits

- **Ceiling sample:** both arms accepted every trial, so this does not measure
  success-rate benefit; it only bounds overhead on compatible, easy tasks.
  Harder tasks/different benchmarks are needed for a success signal.
- **Local-control adapter:** Worker/Durable Object admission, queue, budget and
  checkpoint orchestration are not exercised; the same driver is used for both
  arms, so the contrast isolates model-visible harness plugins.
- **Scope:** compatible workspace tasks only (inputs/outputs under `/app`,
  standard git/Python/shell tools present in the image). TeX/nginx/compiler/
  browser-dependent tasks are outside this arm.
- Cost is OpenCode-reported inference usage; actual invoices and operator time
  are not reconciled. Model-only control accepted 0/4 with no exceptions (it cannot write task files; expected no-tool floor).
