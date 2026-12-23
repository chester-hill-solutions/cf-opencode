# Terminal-Bench benchmark adapters (#1101)

This directory holds Harbor adapters, protocol notes and run commands for the
external benchmark comparison in issue #1101. It is separate from the frozen
R0-23 comparison in `bench/comparison/`.

## Status

Results and conditions are in
[docs/evidence/terminal-bench-2026-12-23.md](../../docs/evidence/terminal-bench-2026-12-23.md)
and its [raw JSON](../../docs/evidence/terminal-bench-2026-12-23.json). The first
compatible-task run has three arms:

- **model-only** control: 0/3 accepted (it cannot edit the task container).
- **OpenCode 1.18.33** baseline: `fix-git` accepted; initial
  `overfull-hbox`/`nginx-request-logging` attempts timed out. A later matched
  three-task baseline attempt failed during agent setup/environment startup
  because the host disk filled.
- **Aboiteau** local-control adapter: 4/4 accepted on compatible tasks
  (`fix-git`, `regex-log`, `sqlite-db-truncate`,
  `log-summary-date-ranges`).

This is a small compatible-task sample, not a leaderboard claim or a completed
three-arm victory claim. See Limits below.

## Pins

| Input | Pin |
| --- | --- |
| Harbor | `0.31.0` (`uv tool install harbor`) |
| Dataset | `terminal-bench@2.0` (task commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`) |
| Model | `subq-savant-1.4` (Harbor name `subq/subq-savant-1.4`) |
| Endpoint | `https://api.subq.ai/v1` (chat completions) |
| OpenCode baseline | `opencode-ai@1.18.33` |
| Aboiteau runtime | repo commit `886fa6d9`; container image `aboiteau:bench-886fa6d9`; image's `@opencode/server@2.6.4` |
| Aboiteau benchmark image | `aboiteau:bench-app-mount` from `Dockerfile.aboiteau` |
| Model limits after discovery | context 131072 / output 16384 |
| Compatible tasks | `fix-git`, `regex-log`, `sqlite-db-truncate`, `log-summary-date-ranges` |

The 4,096 output-token cap originally used for the Aboiteau container caused
reasoning-only failures/timeouts on three tasks; raising it to 16,384 fixed them.
The OpenCode baseline uses the same 16,384 cap for the new comparison; `fix-git`
was accepted by both arms before that correction. Pins and runs are recorded in
the evidence JSON.

## Arms

- **`model-only`** (`model_only:ModelOnlyAgent`): one direct chat-completions
  request with the task instruction, no tools, loop, or environment access. It
  does not edit the container, so failures are expected; this is the raw-model
  control.
- **`opencode`** (Harbor built-in, `opencode-ai@1.18.33`): OpenCode running in
  the task container. The model selector uses provider `subq`; OpenCode 1.18.33
  fails with `Z.responses is not a function` when the provider is named
  `openai` with a custom compatible endpoint.
- **`aboiteau`** (`aboiteau:AboiteauAgent` + `aboiteau_runner.ts`): the real
  Aboiteau container runtime (control server, Stow workspace, OpenCode 2.6.4,
  startup brief plugin, product permissions) with a local driver standing in for
  the Worker/Durable Object admission layer. The adapter maps the task's `/app`
  tree into the Aboiteau `/workspace`, makes `/app` a symlink to `/workspace`
  inside the container, drives one turn with Aboiteau's startup metadata shape,
  and copies the resulting tree back into the task container for Harbor's
  verifier. It grants shell `*` and read/edit for `/app/**` (the workspace
  alias) so a benchmark has no human to answer permission prompts; product hard
  denies remain. It passes no OpenAI-compatible connection overrides to Harbor;
  `SUBQ_API_KEY` stays in the container process.

## Build and run

Run from the repository root after `bun install` (the TypeScript runner imports
`@opencode/client` from the repo's `node_modules`). Set
`SUBQ_API_KEY="$(cat ~/.config/opencode/subq-key)"` and put Docker on `PATH`.

```sh
export PATH="/Applications/Docker.app/Contents/Resources/bin:$PATH"
export SUBQ_API_KEY="$(cat ~/.config/opencode/subq-key)"
export PYTHONPATH="$PWD/bench/terminal-bench"

# Build the Aboiteau base image and the benchmark-only /app-mapping image.
docker build -t aboiteau:bench-886fa6d9 .
docker build -f bench/terminal-bench/Dockerfile.aboiteau -t aboiteau:bench-app-mount .

# Model-only control.
harbor run -d terminal-bench@2.0 -i fix-git -i regex-log -i sqlite-db-truncate -i log-summary-date-ranges \
  -a model_only:ModelOnlyAgent -m subq/subq-savant-1.4 \
  --base-url https://api.subq.ai/v1 --api-key-name SUBQ_API_KEY --api-format openai_chat_completions \
  -o jobs --job-name model-only -y

# OpenCode baseline with the matched model output cap.
CFG='{"provider":{"subq":{"models":{"subq-savant-1.4":{"limit":{"context":131072,"output":16384}}}}}}'
harbor run -d terminal-bench@2.0 -i fix-git -i regex-log -i sqlite-db-truncate -i log-summary-date-ranges \
  -a opencode --ak version=1.18.33 --agent-setup-timeout-multiplier 4 --ak opencode_config="$CFG" \
  -m subq/subq-savant-1.4 --base-url https://api.subq.ai/v1 --api-key-name SUBQ_API_KEY --api-format openai_chat_completions \
  -o jobs --job-name opencode -y

# Aboiteau arm.
export ABOITEAU_IMAGE=aboiteau:bench-app-mount
export ABOITEAU_TURN_TIMEOUT_MS=840000
harbor run -d terminal-bench@2.0 -i fix-git -i regex-log -i sqlite-db-truncate -i log-summary-date-ranges \
  -a aboiteau:AboiteauAgent -m subq/subq-savant-1.4 \
  -n 1 -o jobs --job-name aboiteau -y
```

Secrets stay in the environment; never commit keys or response bodies containing
credentials. `summarize.py <job-dir>...` extracts per-trial reward, exceptions,
tokens, cost and phase durations.

## Limits

- The Aboiteau arm runs the container runtime only. The Worker/Durable Object
  queue, budget, admission and checkpoint orchestration are not run; a local
  driver passes the same startup metadata shape and calls the container API.
- Aboiteau's `/app` alias and `read/edit` allow are benchmark adapter choices.
  Tasks must keep inputs and outputs under `/app` and use tools present in the
  Aboiteau image (git, python3, sqlite3, jq, openssl, tar, zip/unzip, basic
  utilities). TeX, nginx, compilers, browser libraries, primer3 and similar
  task-specific dependencies are not in the image; those tasks were not attempted.
- On arm64 macOS the amd64 task images run under emulation; OpenCode first-time
  setup (apt + npm install) takes roughly 7 minutes and used Harbor's 4x setup
  timeout multiplier. Aboiteau's container runs native arm64.
- OpenCode baseline results for the three additional compatible tasks are not
  yet available: the matched run failed during image setup/startup when the host
  disk filled, not from a benchmark score. Re-run those rows when disk is clear.
- SubQ rates and actual invoices were not reconciled; reported cost is
  OpenCode-reported usage cost and model-only cost is unknown.
