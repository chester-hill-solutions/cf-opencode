# Runtime plugin paths, and feedback capability before dispatch

November 24, 2026. Two related outcomes: the packaged runtime lost its provider
catalogue, and the workspace preflight now answers whether a job can file
harness feedback before it is dispatched.

The [roadmap](../roadmap.md#dispatch-friction) owns sequencing. This receipt
records what was reproduced, what changed, and what a live check returned.

## Catalogue outage

**Symptom.** A fresh conversation on the image built from `5a88e6d` reported
`providers: []`, `models: []`, and `integrations: []`. Its first turn failed with
`Agent not found: "build"`. Existing conversations were unaffected because they
still carried an earlier catalogue in their running runtime.

**Root cause.** `runtime/opencode/options.ts` registered bundled plugins with
paths that resolve to a directory:

```ts
new URL("repository-inspection", import.meta.url)
new URL("harness-feedback", import.meta.url)
```

OpenCode imports each configured plugin as a module. Bun cannot import a
directory, so plugin activation failed and the runtime came up with no provider
catalogue. The same defect kept the harness-feedback reporting tool absent even
when its environment was configured, which is the symptom reported in
[#150](https://github.com/chester-hill-solutions/cf-opencode/issues/150).

**Reproduction.** A local `linux/amd64` image built from the same Dockerfile
(`605 MB`) run with `WORKSPACE=/workspace` returned:

| State | Integrations | Providers | Models |
| --- | --- | --- | --- |
| Directory plugin paths | 0 | 0 | 0 |
| `server.ts` plugin paths | 334 | 1 | 10 |

Direct module import confirmed the distinction: importing the plugin directory
failed with `Cannot find module .../repository-inspection`, while importing
`.../repository-inspection/server.ts` returned its default export.

**Fix.** [PR #155](https://github.com/chester-hill-solutions/cf-opencode/pull/155)
points both entries at `server.ts` and adds a regression test asserting every
configured plugin path is an importable file. The rebuilt image was repinned in
[PR #156](https://github.com/chester-hill-solutions/cf-opencode/pull/156) and
[#157](https://github.com/chester-hill-solutions/cf-opencode/pull/157).

**Live verification.** Worker version `8aea1c51` (18:37Z) then `0e767fa0`
(18:43Z) served the fixed image. The onboarding runtime returned `578` models.
A new conversation completed a turn (`lastReply: "OK"`) and reported its
provider and integration list.

**Residual.** The first provider or integration call can return
`Location plugins did not finish activating` for about two seconds after the
HTTP server answers. The admission retry covers it; `/api/info` readiness does
not currently wait for plugin activation.

## Feedback capability in the preflight

[PR #154](https://github.com/chester-hill-solutions/cf-opencode/pull/154) adds a
bounded `feedback` field to the passive workspace preflight:

- availability from the same gate that provisions the reporting tool, so it
  cannot claim the tool is present when it would not be;
- when unavailable, the supervisor filing path with its receipt fields, or the
  exact opt-in variable and the configuration names still missing;
- the resolved repository revision stays beside it, so the report is tied to a
  checkout.

The container reports the checkout; the Worker adds the conversation-specific
gate; the shared parser rejects inconsistent combinations. Tests cover the
available state, the not-opted-in state, the incomplete-configuration state, the
supervisor receipt path, and CLI rendering without secrets.

**Live readback** from `work-150-preflight-b` before any submission:

```json
{
  "status": "needs_verification",
  "repository": {
    "kind": "git",
    "head": "62c10b75e3cbdcd9c55aa4e0cfb6cbeeda7181ae",
    "branch": "aboiteau/150-feedback-preflight",
    "dirty": null
  },
  "feedback": {
    "reporting": "unavailable",
    "reason": "configuration_incomplete",
    "supervisor": null,
    "optIn": {
      "variable": "HARNESS_FEEDBACK_REPORTERS",
      "conversationKey": "work-150-preflight-b",
      "missing": [
        "HARNESS_FEEDBACK_REPOSITORY",
        "HARNESS_FEEDBACK_GITHUB_TOKEN",
        "HARNESS_FEEDBACK_REPORT_TOKEN",
        "HARNESS_FEEDBACK_ORIGIN"
      ]
    }
  }
}
```

The report states that this workspace cannot file feedback and names every
missing configuration item. It does not claim GitHub accepted a report or that
the checkout stayed unchanged; a presence check cannot prove either.
