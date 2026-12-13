# OpenAI-compatible client access

This optional channel connects a client to one Aboiteau agent. The default deployment has it **off**. Operators can set `PROVIDER_CHANNEL_MODES` to `model`, `agent`, `both`, `brokered-agent`, or `brokered-both`. Every other value disables issuance and use. Owners can still revoke keys. Re-enabling a mode reactivates its unexpired, unrevoked keys.

Before enabling a hosted integration, verify the upstream agreement covers the account, credential custody, application and downstream users. Review [OpenAI Services Agreement §§2–3](https://openai.com/policies/services-agreement/), including its API key transfer restrictions. Verify the configured agent provider and any auxiliary services separately. Treat a paid passthrough or hosted customer-key arrangement as a separate approval decision. Enabling this channel does not grant upstream rights.

## Connect a client

1. In **Settings → Channels → OpenAI-compatible API**, select **Manage API keys** as the verified workspace owner. A shared workspace role or delegated Slack agent cannot issue keys.
2. Choose a mode and set a request limit and expiration. Copy the new key once into the client's secret store. Create one key per client. If creation was interrupted, reload the list, revoke the unknown key and start again.
3. Set the base URL to `https://<your-host>/v1`. Authenticate with `Authorization: Bearer <Aboiteau key>`. Use the exact alias returned by `GET /v1/models`. Neither the upstream credential nor a browser cookie or admin token authorizes this endpoint.

This JavaScript example uses the OpenAI SDK. Set the environment variables only in a trusted process. Persist the operation ID before submitting and reuse it only for the same logical request.

```js
import OpenAI from "openai"

const api = new OpenAI({
  apiKey: process.env.ABOITEAU_CLIENT_KEY,
  baseURL: process.env.ABOITEAU_BASE_URL,
  maxRetries: 0,
})
const { data: [target] } = await api.models.list()
const operation = crypto.randomUUID()
const answer = await api.responses.create(
  { model: target.id, input: "Summarize the supplied text.", background: true },
  { headers: { "Idempotency-Key": operation } },
)
console.log(answer.id, answer.status)
// Poll at a reasonable interval with api.responses.retrieve(answer.id).
// To request cancellation call api.responses.cancel(answer.id).
```

## Capabilities

| Mode | What a request authorizes |
| --- | --- |
| Model only | A single GPT-6 Luna request through the fixed OpenAI endpoint and this agent's active OpenAI API key. There is no global or subscription fallback. The caller executes any declared functions and returns results by call ID. No Aboiteau workspace starts. |
| Agent access | A separate queued turn in a new private conversation, using the agent’s configured model and tools. It can incur charges or make external changes under the agent’s existing permissions. It cannot select an existing conversation, run client-defined functions or override generation settings. An approval or question requests a stop and surfaces an error. The channel never supplies an answer or permission. |

Each call is independent. Supply any history explicitly. For agent access, prior text becomes quoted context and the last user message is the task. The channel does not grant the caller control over the system prompt.

| Method and path under `/v1` | Behavior |
| --- | --- |
| `GET /models`, `GET /models/{alias}` | Return the one alias for this agent and mode. |
| `POST /chat/completions` | Text messages, one choice, JSON or SSE. The stream ends with `[DONE]`. Use `stream_options.include_usage` to request usage when reported. |
| `POST /responses` | Text or supported message items, optional instructions, JSON or SSE. For asynchronous work use `background: true` with storage enabled and streaming disabled. |
| `GET /responses/{id}` | Read a stored response with the exact key that created it. |
| `POST /responses/{id}/cancel` | Request cancellation of a background response. Poll until terminal. A provider already executing may finish and bill before cancellation takes effect. |

Streaming delivers the settled reply in protocol events. It does not expose live token timing. Model-only requests accept plain function declarations, calls and matching outputs, and text or JSON-object format. Upstream reasoning is disabled for function calling. Sampling overrides are unsupported. Output is limited to 4,096 tokens. Hosted tools, multimedia, previous-response chaining, structured schemas and unknown fields are unsupported. The [request schemas](../src/provider-channel/protocol.ts) define the accepted subset. Client support for custom endpoints alone cannot guarantee compatible options.

## Limits, recovery and privacy

- Maximum 10 unexpired keys per agent, 1–90 days to expiration, 1–100 new submissions per UTC day per key. Accepted submissions consume the request allowance even if execution fails. Existing IP limits also apply. Limit JSON to 64 KiB, including the normalized request.
- Use a unique `Idempotency-Key` of 1–128 visible ASCII characters for every new operation. Identical retries on the same endpoint and key share a receipt for up to 24 hours. A changed payload with the same key returns 409. A new key, an expired receipt or a missing idempotency header can start new work. A synchronous request waits up to two minutes. Disconnecting does not cancel work. Agent stop requests begin after five minutes.
- Responses default to retrievable. `store: false` disables retrieval. Chat has no retrieval endpoint. **All modes keep a private replay receipt, including the reply, for up to 24 hours** even when retrieval is disabled. Pending inputs are stored until dispatch or terminal failure. The model request sets upstream `store: false`. Existing provider, operational logging and accounting policies still apply. Agent cleanup uses the guarded workspace deletion path. Active or unsettled work can outlive a receipt.
- Request counts alone cannot cap spend. Agent mode uses normal turn admission and accounting. Model mode reserves $0.266 before dispatch against the agent's daily admission budget. It computes standard cost from provider-reported tokens at [GPT-6 Luna rates](https://developers.openai.com/api/docs/models/gpt-6-luna) of $0.10 per million uncached input, $0.01 cached input, $0.125 cache writes and $0.50 output. Prompts over 272,000 input tokens double the input rates and multiply the output rate by 1.5. The reservation covers the model’s full 1.05M context at these rates, even for small prompts. Recheck rates and reservation sizing before enabling. These figures are estimates, separate from the provider invoice. Missing usage after an uncertain dispatch keeps the hold for reconciliation and never automatically resends inference.
- Revoke a compromised key immediately. Revocation blocks future use and retrieval and requests a stop on active agent work. It cannot undo external actions. Review upstream charges and rotate upstream credentials separately if they were exposed.

## Isolated private agent runs

`brokered-agent` enables a restricted agent channel. `brokered-both` also enables ordinary model-only requests. Issue separate agent keys after changing modes. Keys for trusted and isolated agent execution are mutually incompatible. Existing trusted keys stay revocable and can work again if you restore the previous mode. Revoke them before switching if that is undesirable.

Keep this feature off until the exact image and Worker pair pass a disposable, synthetic native-container rehearsal. The control server must acknowledge broker version `v1` at configuration. The current image pin is unchanged. Drain or cancel pending runs and stop their containers before rolling back to a Worker that predates the private namespace.

The first supported configuration requires a blank repository, the exact agent default `openai/gpt-6-luna`, one active OpenAI API key in that agent’s encrypted store, and native [Cloudflare outbound interception](https://developers.cloudflare.com/containers/configuration/outbound-traffic/). The workspace policy must permit Internet access because the broker contacts OpenAI. Off, filtered, OAuth, a custom transport, a required external browser, legacy restores, unsupported providers and missing capability proof fail closed. There is no fallback to trusted execution.

- Each run gets a fresh private workspace. It starts with general Internet disabled. The only intercept is HTTP to `provider.aboiteau`. The control plane writes a short-lived grant into OpenCode’s config and never imports account seeds or syncs provider credentials there. The Worker enforces the job identity, verified owner, client key, model, credential revision and cancellation state before forwarding to the fixed OpenAI Chat Completions endpoint. Only the Worker uses the long-lived key for this inference.
- Processes in this workspace can read and spend its grant. That includes sending workspace content to the fixed model. A grant is limited to eight admitted inference attempts and five minutes from submission. Invalidated sessions cannot recall a request already in flight. The normal agent reservation applies alongside the model reservation for each call. The broker meters reported usage before returning a reply. Conversation replay still checks the terminal usage evidence. An uncertain inference retains its budget hold.
- This protects the isolated channel only. The trusted agent modes, ordinary Work and Slack runs, account runtime, existing archives and provider administration retain their current trust assumptions. In trusted workspaces, repository-controlled tools share the OpenCode user and may read local provider credentials. Avoid connecting the same upstream key to a workspace running untrusted code in those modes.

## Local compatibility evidence

With the project and pinned runtime dependencies installed, run `bun test tests/provider-protocol.test.ts`, `bun --no-env-file scripts/smoke-provider-clients.ts` and `bunx vitest run test/provider-channel.test.ts test/provider-agent.test.ts test/provider-broker.test.ts`. These tests use an in-process synthetic transport for OpenAI SDK and OpenCode clients, plus the Worker pool with mocked upstream inference. Additional tests exercise real durable admission, replay, cancellation and retained reply selection without running a model. They exercise both APIs, matching function IDs, replay, cancellation, revocation and scope. They do not establish live provider billing or compatibility with every coding harness.

## Private repository rehearsal

The [repository broker](../src/provider-channel/repository-broker.ts) is a separate internal host adapter. It has no public route or mode. The agent channel still refuses repository-backed isolated jobs. Ordinary Work, Slack, and trusted provider modes retain their existing credential exposure.

A trusted host must own the container lease, pin the qualified image, stage a fresh checkout through a trusted source path, bind the HTTP interceptor to one durable slot, and provide current server-side turn and objective facts. It must verify the effective accounting policy, prohibit prior workspace or account restoration, and never load credentials into that checkout. The adapter constructs fresh startup options with general Internet disabled, no account or browser settings, and a new control credential. Before accepting inference it checks the control server's broker acknowledgement, accounting policy, runtime generation, image label and exact repository receipt. These checks cannot certify an arbitrary image or establish that a host handled checkout and cleanup correctly.

The only model grant supplied to OpenCode expires within five minutes. Repository processes can read that capability and submit workspace content to the fixed model. It admits at most three distinct requests for a read, patch and final reply. Each request requires a current single-slot branch grant, its verified workspace owner, a live objective dispatch grant for the repository broker, the exact turn, binding, model, provider revision and current Settings. The objective must cover the conservative envelope across approved siblings. The zero-dollar pilot cannot authorize this path for paid inference.

Each attempt acquires the existing Settings model hold. A private receipt records uncertainty before dispatch. A duplicate, concurrent call or unresolved attempt cannot repeat inference. After the sender stops, [recovery](../src/provider-channel/repository-broker-calls.ts) can finish a known settlement or release a provably unsubmitted reservation. An unconfirmed dispatch retains its hold pending an exact, reviewed Settings reconciliation. Reconciliation never supplies another inference attempt. Treat expired grant files as private and retire the checkout and its temporary state after use.

### Stop and account for one repository slot

The broker is an internal prerequisite for coding. A saved [Objective](objectives.md)
still supports only an explicitly approved private text response. There is no route
from that response to a repository broker.

* Store the private broker in the same Conversation Durable Object as its
  Work turn. Bind one slot to the trusted objective, running turn, session
  and checkout for its lifetime. The broker checks the active Work record
  and its bound repository receipt before setup and every send. A new process must recover that same slot.
  Never remint a fresh one on retry. The trusted host supplies committed
  spend outside this allocation.
* Before startup the child must cover three $0.266 calls ($0.798), plus prior
  commitments. The parent must cover that amount for every approved sibling.
  A lower daily cap can still stop a subsequent call. Before sending, the
  broker verifies the exact hold and current authority. A daily refusal seals
  the slot without recording an inference charge.
* Use the existing authorized [Work Stop](../src/conversation/delivery-controls.ts)
  action for the exact turn. It seals the matching broker in the same
  transaction as the interrupt intent. If that runtime is offline, HTTP 202
  records a deferred request. A failed interrupt acknowledgement leaves the
  seal in place. Re-read the turn before acting again. Stopping the broker
  cannot prove interruption or undo tool effects.
* A request past the last authorization point can still cost money. Reported
  usage settles even if its output is withheld. Work keeps cancellation
  settlement pending while any matching broker hold is unresolved. For
  internal teardown [seal the broker](../src/provider-channel/repository-broker-calls.ts),
  stop the sender and recover only after quiescence.
* Inspect [repositorySpend](../src/provider-channel/repository-spend.ts) inside
  the trusted host. Match its objective, turn, slot and per-call reservation
  IDs. Report known charges separately from the total. The unconfirmed
  reservation amount is potential held capacity. Its release may have
  succeeded already. Read Settings for live headroom. Missing usage after
  possible dispatch leaves the total unknown, including after an HTTP error.
  An operator may acknowledge uncertainty without supplying a cost. A confirmed
  ledger entry does not resolve that uncertainty. After that acknowledgement
  the stopped turn reports a closed reservation and unknown cost. A terminal
  turn with uncertain private usage cannot transfer its output. An observed charge above
  the allocation remains visible in full.

These are bounds on [modeled token charges](../src/provider-channel/pricing.ts).
The broker uses one fixed model, the standard rate card, a 4,096-token output
limit and validates reported totals up to 1,050,000 tokens. It cannot guarantee
an invoice ceiling, detect unreported usage, account for infrastructure or
price arbitrary external tools. Other providers and direct SDK credentials
do not qualify for this path. The [ordinary Work admission regression](../test/budget-exposure.test.ts)
continues to show how a $0.10 hold can precede $5 of reported cost.
A real coding launch still needs enforced native isolation, one canonical
host allocation across restarts, provider limits and independent effect checks.

The [Worker tests](../test/repository-broker.test.ts) and [signed-in stop cases](../test/helpers/repository-stop.ts) use real local Settings and D1 with a synthetic native container binding and mocked upstream. Hosted checkout, interception, archive handling and provider billing still require separate qualification. No production image or deployment setting changes here.
