# Measurements

Two harnesses: one against a **deployed** Worker, one against the **container**.

## Worker + SSE (`bench/measure.ts`)

```sh
HARNESS_URL=https://cf-opencode.<account>.workers.dev \
API_TOKEN=… \
bun run bench/measure.ts bench
```

Measures:

- `/health` latency (p50/p95/min/max over 50 requests) — Worker + DO routing overhead
- SSE connect (time to the `: connected` frame)
- a full turn: message → first `assistant` event → `settled`

The turn numbers include model latency and any container cold start. The
overhead metrics are the harness's own cost.

## Container (`bench/container.sh`)

```sh
bench/container.sh                # Apple container
RUNTIME=docker bench/container.sh # Docker-compatible engine
```

Measures:

- cold start: container launch → control `/health`
- start: `stow-s3` + `opencode serve` ready
- local S3 health
- checkpoint: time and size of the R2-bound tar.gz
- restore: time to extract a checkpoint back into the workspace

## Targets

| Metric | Target | Notes |
| --- | --- | --- |
| `/health` p50 | < 10 ms | Worker + DO, no container |
| `/health` p95 | < 25 ms | |
| SSE connect p50 | < 100 ms | |
| settled overhead over last assistant token | < 2.5 s | polling pump; < 250 ms once the warm stream lands |
| cold start (container → control /health) | < 10 s | lite instance |
| start (stow-s3 + opencode) | < 5 s | |
| checkpoint size | < 50 MB | deps excluded, `.git` + state included |
| checkpoint time | < 2 s | |
| restore time | < 3 s | |

## Recording results

Append a dated block to `bench/RESULTS.md`:

```
## 2026-11-06 — local / Workers Builds

| metric | value |
| --- | --- |
| /health p50 | … |
| /health p95 | … |
| SSE connect p50 | … |
| first assistant | … |
| settled | … |
| cold start | … |
| checkpoint | … MB / … ms |
| restore | … ms |
```

## Offline memory controls (#474)

```sh
bun --no-env-file --no-install bench/memory.ts
bun --no-env-file --no-install test tests/memory-evaluation.test.ts tests/work-register.test.ts
```

The first command emits a redacted JSON manifest. Record the Git revision
alongside it. The second runs the controls covered by the existing `tests`
CI path. Neither command needs a model, network, install or retained data.

**Freeze v2, seed 474.** Use the written order, no sampling or retries. Start
each synthetic case from empty state. Each history key is an evidence ID in
a prior session, in insertion order. Apply `deletion` as a forget operation
before the query; `foreign` stays in A when the query opens in B. Never send
labels or the reference solution to the subject. Develop on rename and
unknown only. Hold out fix, decision, screen, audio, switch and forget. The
split is public and procedural, not a blind holdout. The test pins the digest
of the protocol, cases and ledger input. Version changes before any tuning.

The null policy reads no history, abstains and leaves the ledger unchanged.
Its failures count. The L2 grader executes the base and reference controls;
real edits require isolated grading. In every arm, task pass means L2 passes,
the exact expected answer is returned, or the subject correctly abstains
on an unanswerable task. Retrieval and citations never change task pass.
Version 2 corrects v1's citation requirement for task pass. With identical
correct answers and a verified fix both arms score 8/8, for zero gain.
Off has no citation requirement (null per row, zero required).
Pixel grid and PCM samples are synthetic labels for modality controls,
not evidence of a working image or audio path. Dispatch is prohibited.
Only fixed IDs, counts, flags and protocol metadata leave the runner.

**Comparison rule, not rollout approval.** After #469–#473, replay all
five arms with the same pinned model, tasks, seed and manifest limits.
Reranking requires a separate arm. Keep every scheduled task in each
denominator, including errors and timeouts. Block missing pairs, model,
modality, grading or resource receipts. Compare held-out pass counts on the
same six IDs: (wins minus losses) / 6 versus model-backed off must reach
+15 percentage points. Match by ID and frozen split; duplicate, missing or
reassigned observations block scoring. Separately require each candidate
to have zero harmful recalls per eight attempts, 3/3 correct abstentions,
5/5 exact citations backed by retrieved evidence and no extra citations.
A wrong citation fails provenance even when the answer is right. Any cross-scope
or forgotten disclosure, unauthorized media dispatch or budget bypass
fails the run. Record nearest-rank p95 whole-turn latency, total USD and
maximum resident bytes over all attempts, with observed/planned coverage.
Unknown measurements stay null. No paid run is authorized. The offline
control cannot enable automatic recall or establish a model benefit.
