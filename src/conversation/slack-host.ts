import { OpenCodeWorkerd } from "../../runtime/opencode/workerd"
import { OpenCodeHarness } from "agents/harness/opencode"
import { ACCOUNTING_POLICY_CONFIG } from "../accounting-policy"
import type { Env } from "../env"
import { createProviderProxyGrant, PROVIDER_PROXY_ID, type ProviderProxyScope } from "../provider-egress"
import { providerProxyConfig } from "../provider-proxy-config"
import { conversationSettings } from "../vault"
import { workspaceSettings } from "../workspace-egress"
import { channelModel } from "../provider-channel/types"
import { channelRates } from "../provider-channel/pricing"
import { agentKeyPrefix, parseConversationKey } from "../tenancy"
import { ConversationStore, type ConversationState } from "../state"
import { EMBEDDED_MARKER, SESSION_OWNER_KEY, SessionOwnerError, isEmbeddedSessionOwnerMetadata } from "./session-owner"
import { activeSlackDispatch, type SlackHistoryPlugin } from "./slack-retrieval"

const pinnedKey = "conversation:embedded-slack-key"

function fresh(storage: DurableObjectStorage) {
  if (Array.from(storage.kv.list({ limit: 1 })).length) return false
  return !storage.sql.exec("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB '_cf_*' LIMIT 1").toArray().length
}

// An alarm need not carry the name. Match the immutable DO identity, not
// the forwarded header. The server setting selects only previously empty DOs.
export function selectSlackHost(ctx: DurableObjectState, env: Pick<Env, "CONVERSATION"> & { SLACK_EMBEDDED_KEY?: string }) {
  const { storage, id } = ctx
  const saved = storage.kv.get<string>(pinnedKey)
  const key = saved ?? env.SLACK_EMBEDDED_KEY
  if (!key || !id.equals(env.CONVERSATION.idFromName(key))) {
    if (saved !== undefined) throw new SessionOwnerError("Invalid pinned Slack owner")
    return
  }
  const agent = parseConversationKey(key)
  if (!agent || !/^[CG][A-Z0-9]{1,63}:\d+\.\d+$/.test(key.slice(agentKeyPrefix(agent).length))) {
    throw new SessionOwnerError("An isolated Slack thread is required")
  }
  if (saved) {
    if (!isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, storage.kv.get(SESSION_OWNER_KEY))) {
      throw new SessionOwnerError("Missing embedded Slack owner")
    }
    return saved
  }
  if (!fresh(storage)) return
  storage.transactionSync(() => {
    storage.kv.put(SESSION_OWNER_KEY, EMBEDDED_MARKER)
    storage.kv.put(pinnedKey, key)
  })
  return key
}

// Only the existing agent-scoped egress can exchange this short-lived grant.
// A warm SDK can outlive the grant, so issue it for the individual request.
async function forward(ctx: DurableObjectState, key: string, request: Request) {
  const handler: ((input: { props: ProviderProxyScope }) => Fetcher) | undefined = Reflect.get(ctx.exports, "ProviderEgress")
  if (!handler) throw new Error("Provider egress unavailable")
  const grant = await createProviderProxyGrant(key, channelModel)
  request.headers.set("authorization", "Bearer " + grant.token)
  return handler({ props: grant.scope }).fetch(request)
}

export function slackHost(ctx: DurableObjectState, key: string, env: Env) {
  const store = new ConversationStore(ctx.storage)
  const settings = conversationSettings(env, key)
  let history: SlackHistoryPlugin | undefined
  const harness = new OpenCodeHarness({
    defaults: { model: { providerID: PROVIDER_PROXY_ID, id: channelModel }, agent: "build" },
    async opencode({ storage }) {
      if (!history) throw new Error("Slack history plugin missing")
      const local = await createProviderProxyGrant(key, channelModel)
      const config = providerProxyConfig(channelModel, local.token)
      const provider = config.providers[PROVIDER_PROXY_ID]
      if (!provider) throw new Error("Missing scoped provider")
      const { input, output, cachedInput, cacheWrite } = channelRates
      let promptID: string | undefined
      return OpenCodeWorkerd.create({
        storage, models: { fetch: false },
        config: { ...ACCOUNTING_POLICY_CONFIG, default_agent: "build", model: config.model,
          permissions: [{ action: "execute", resource: "*", effect: "deny" }],
          providers: { [PROVIDER_PROXY_ID]: { ...provider, models: { [channelModel]: {
            ...provider.models[channelModel], cost: { input, output, cache: { read: cachedInput, write: cacheWrite } },
          } } } } },
        async fetch(input, init) {
          const request = new Request(input, init)
          if (request.headers.get("authorization") !== "Bearer " + local.token ||
              (await workspaceSettings(settings)).model !== config.model) throw new Error("Unexpected Slack provider")
          const state = await store.get()
          if (!state.sessionID || activeSlackDispatch(state, state.sessionID, key).promptID !== promptID) {
            throw new Error("Missing Slack dispatch")
          }
          return forward(ctx, key, request)
        },
        plugins: [{ id: "aboiteau.slack-only", async setup(context) {
          await context.session.hook("context", async request => {
            // OpenCode retains prior tool results in a reused session. Only the
            // admitted prompt and its own continuation may reach this provider.
            promptID = undefined
            const dispatch = activeSlackDispatch(await store.get(), request.sessionID, key)
            const start = request.messages.findIndex(message => message.id === dispatch.promptID)
            if (start < 0 || request.messages[start]?.role !== "user") throw new Error("Missing owning Slack prompt")
            request.messages.splice(0, start)
            promptID = dispatch.promptID
          })
          await context.tool.transform(tools => {
            for (const tool of tools.list()) tools.remove(tool.id)
          })
        } }, history],
      })
    },
  })
  return {
    conversationKey: key,
    harness,
    installSlackHistory(plugin: SlackHistoryPlugin) { history = plugin },
    // This tool set cannot create or change a workspace revision.
    async capture(state: ConversationState) {
      return state.transport === "slack" && !state.workspaceRepository
    },
  }
}
