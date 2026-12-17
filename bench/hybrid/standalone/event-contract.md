# PORT-5b.1 · OpenCode durable event contract (#463)

**Result: replay verified locally; cancellation compatibility blocked.** This
investigation for #483 under #481 does not release the #456 integration hold.

From the repository root, use frozen installs at `.`, `runtime/opencode` and
`bench/hybrid/harness`. The fixture uses only the local deterministic provider.
It starts the existing server on loopback with private temporary HOME/XDG
directories and project config and model fetch disabled.

```sh
bun --no-env-file --no-install bench/hybrid/standalone/portable-opencode-verify.mjs --event-contract
bun test bench/hybrid/standalone/event-contract.test.ts tests/work-register.test.ts
bun run test:workers test/usage-sources.test.ts test/session-unreplayable.test.ts
node bench/hybrid/harness/verify.mjs
```

Exit zero from the first command means the pinned observations were reproduced,
including the **blocked** case. Unexpected changes fail the run. The JSON
contains package versions, source hashes, event envelopes, message IDs and
usage, without prompts, tool arguments, paths to temporary state or secrets.

## What was measured

- **Pins.** The [#480 matrix](../../../scripts/portability/packages.ts) checks
  direct dependencies and locks. The probe also reads the installed client,
  server, schema, plugin and util in both trees, the root client and the
  benchmark SDK (all 2.4.2), and Effect (4.1.0). An injected SDK 2.4.3
  fails before `Bun.spawn`; no lock or installed package is edited.
- **Native server.** macOS arm64, Bun 1.4.4, `runtime/opencode/server.ts`,
  `events.persist: true` in `runtime/opencode/options.ts`. A fresh session has
  empty history. Submit `msg_fixture463replay` once. Hold the provider after
  entry to `doStream`, abort the following log at `log.synced` 5, then let the
  provider finish. Reading `after: 5` yields 6–11 and watermark 11. Restart
  the server on the same state. Full history, IDs, event bodies and the suffix
  match exactly. From prompt submission through the last post-restart suffix
  read, the provider entry log records one invocation. This observation does
  not cover later work or retries outside that window.
- **Usage.** Sequence 10 is `session.step.ended` (10 input, 1 output, zero
  fixture cost); 11 is `session.execution.succeeded`. `durableUsageEvent`
  binds the source to the assistant. Removing the price raises
  `UnknownUsagePriceError`. The fixture rejects missing, foreign, skipped or
  mis-versioned rows and incorrect sync markers. These checks describe this
  bounded transcript, not general guarantees of the production reader.
- **Light SDK.** The separate existing workerd verifier passed direct and
  CodeMode submissions across object eviction, with two provider calls per
  tool round trip, no native binding and no duplicate usage after a lost
  acknowledgement. It does not exercise the HTTP disconnect or permission case.
- **Linux CI host.** The `check` job runs `event-contract.test.ts` as a
  direct process on `ubuntu-latest`. It reuses the root and runtime installs
  plus the harness graph from `scripts/portability/check.ts --install`. The test logs OS, architecture, Bun version, replay cursors and
  the blocked cancellation observation. A passing probe reproduces the late
  callback; it does not qualify revocation or run the checker image.
- **Linux image reference only.** The [earlier Linux ARM64 episode](../../../docs/evidence/hybrid-portable-opencode-linux-2026-12-02.json)
  used Bun 1.4.5 on image
  `sha256:0111bc030369792a576f72aecce8a68b8ee33b2a6f9c0a051bdd241b609308e2`.
  The runtime lock matches; server and options hashes differ. No container
  runtime was available locally. The host test does not exercise image
  staging in `verify-portable-container.mjs` or the ordinary Stow-backed
  verifier invoked by `portable-linux-driver.mjs:50` (with or without
  `--product`). Both remain unverified here. No task VM, live inference,
  real settlement or production integration was tested.

## Minimal upstream case: a late permission reply resumes a cancelled callback

1. Register a synthetic CodeMode tool that awaits `ctx.permission.assert`
   and appends one local marker after it resolves. Configure an `ask` rule.
2. In the control session, reply `once`. The marker appears once, the
   continuation returns the fixed value and two usage sources are recorded.
3. In a fresh session, interrupt with `resume: false` while the request is
   pending. Wait for `session.tool.failed` v2, `session.step.failed` with
   usage, then `session.execution.interrupted` (`user`). There is no marker.
4. The same request remains in `permission.list`. Replying `once` appends
   the marker **after** interruption. The durable log still ends at the same
   interruption. The callback continued. No further model entry was observed
   through the final call-log read. The tool has no workspace access.

A terminal log alone cannot certify revocation. Keep this as a blocker for
effectful integration until cancellation fences pending approvals and late
callbacks. No upstream pin change is proposed. [Replay discussion](https://github.com/anomalyco/opencode/issues/35015)
and [CLI persistence discussion](https://github.com/anomalyco/opencode/issues/42839)
are context; the measured launch is neither stock CLI nor ACP.
