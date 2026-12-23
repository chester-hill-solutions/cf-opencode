# Terminal-Bench comparison (#1101)

This directory holds the Harbor adapters and protocol for the external benchmark
comparison in issue #1101. It is separate from the frozen R0-23 comparison in
`bench/comparison/`.

## Status

First results are in [docs/evidence/terminal-bench-2026-12-23.md](../../docs/evidence/terminal-bench-2026-12-23.md):
Terminal-Bench 2.0 (`terminal-bench@2.0`), model `subq-savant-1.4` through the
OpenAI-compatible SubQ endpoint, three tasks. Model-only accepted 0/3; OpenCode
accepted 1/3 (`fix-git`) with two task-timeout failures. The Aboiteau arm needs
a Terminal-Bench adapter and is not yet scored; do not describe this as a
completed three-arm comparison.

## Pins

| Input | Pin |
| --- | --- |
| Harbor | `0.31.0` (`uv tool install harbor`) |
| Dataset | `terminal-bench@2.0` (task commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`) |
| Model | `subq-savant-1.4` (Harbor name `subq/subq-savant-1.4`) |
| Endpoint | `https://api.subq.ai/v1` (chat completions) |
| Tasks | `fix-git`, `overfull-hbox`, `nginx-request-logging` |

The task list is fixed before scored runs. Do not swap tasks based on results.
One sample per task, task-default timeouts, no per-task hints or prompt tuning.

## Arms

- **`model-only`** (`model_only:ModelOnlyAgent`): one direct chat-completions
  request with the task instruction, no tools, loop, or environment access. It
  does not edit the container, so task failures are expected; this is the control
  for what the raw model contributes.
- **`opencode`** (Harbor built-in, pinned to `opencode-ai@1.18.33`):
  OpenCode running in the task container as the harness baseline. This is the
  same harness family Aboiteau embeds. The model selector uses provider `subq`
  (OpenAI-compatible chat completions through the custom base URL); OpenCode
  1.18.33 fails with `Z.responses is not a function` when the provider is named
  `openai` with a custom compatible endpoint.
- **Aboiteau** (pending): a thin adapter that runs Aboiteau against the task
  needs a disposable task environment or an equivalent protocol; a different
  stock workspace would not be the benchmark environment.

## Run

```sh
export PATH="/Applications/Docker.app/Contents/Resources/bin:$PATH"
export SUBQ_API_KEY="$(cat ~/.config/opencode/subq-key)"
export PYTHONPATH="$PWD/bench/terminal-bench"

harbor run -d terminal-bench@2.0 \
  -i fix-git -i overfull-hbox -i nginx-request-logging \
  -a model_only:ModelOnlyAgent \
  -m subq/subq-savant-1.4 \
  --base-url https://api.subq.ai/v1 \
  --api-key-name SUBQ_API_KEY \
  --api-format openai_chat_completions \
  -o jobs --job-name model-only -y

harbor run -d terminal-bench@2.0 \
  -i fix-git -i overfull-hbox -i nginx-request-logging \
  -a opencode \
  --ak version=1.18.33 \
  --agent-setup-timeout-multiplier 4 \
  -m subq/subq-savant-1.4 \
  --base-url https://api.subq.ai/v1 \
  --api-key-name SUBQ_API_KEY \
  --api-format openai_chat_completions \
  -o jobs --job-name opencode -y
```

Secrets stay in the environment; never commit keys or response bodies containing
credentials. Harbor writes per-trial trajectories, verifier output and token
usage under the job directory. Publish the aggregate and conditions in
`docs/evidence/`.

## Limits

- Two arms, one run; results are a first subset, not a leaderboard claim or a
  product-quality proof.
- `model-only` cannot act in the terminal environment by design. Its score is a
  lower bound on model-only terminal work, not a matched tool-capability control.
- OpenCode receives the task's agent environment and Harbor's default agent setup;
  its tools/system prompt are the product configuration, not a claim of exact
  parity with Aboiteau. On arm64 macOS the amd64 task image runs under
  emulation and first-time agent setup (apt + npm install) exceeded Harbor's
  default 360 s; use the 4x setup-timeout multiplier recorded above.
- SubQ published-rate pricing and actual invoices were not reconciled here; token
  counts are retained and dollar cost stays unknown unless a published rate is
  recorded.
