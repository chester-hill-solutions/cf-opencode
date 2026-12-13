import { env, SELF, runInDurableObject } from "cloudflare:test"
import { beforeAll, describe, expect, it, vi } from "vitest"
// @ts-expect-error raw SQL migration
import migration from "../migrations/0002_auth_identity.sql?raw"
import { applyMigration } from "./helpers/tenancy-schema"
import type { Env } from "../src/env"
import { slackAccess } from "../src/slack-access"
import { conversationKey } from "../src/tenancy"
import { slackRoute, teamOptions, teamRoute } from "../src/workspace-team-route"
import type { WorkspaceTeam } from "../src/workspace-team"
import type { SlackPolicy, SlackAccessView } from "../src/slack-policy"
import { handleSlackInteraction } from "../src/slack-interactivity"

const db = env.TENANCY as D1Database
const fixture = { ...env, SLACK_BOT_TOKEN: "synthetic" } as unknown as Env
const agent = { tenantID: "room", agentID: "agent01" }
const actor = { team: "T1", user: "U1", channel: "C1" }
const key = conversationKey(agent, "C1:1.2")
const origin = "https://worker.test"
const selected: SlackPolicy = { mode: "selected", userIDs: ["U1"], channelIDs: ["C1"], allowDMs: false }
type View = Extract<SlackAccessView, {policy: SlackPolicy}>

function browser(role: string, value?: unknown) {
  return slackRoute(new Request(origin, value ? { method: "PUT", body: JSON.stringify(value) } : {}), fixture, role, agent)
}
const read = async () => (await browser("u1")).json<View>()
const save = (expectedRevision: string, policy: SlackPolicy) => browser("u1", { expectedRevision, policy })

beforeAll(async () => {
  await applyMigration(db, migration)
  await db.prepare(`INSERT INTO "user"(id,name,email,email_verified) VALUES ('u1','One','one@example.test',1),
    ('u2','Two','two@example.test',1),('u3','Three','three@example.test',0)`).run()
  await db.prepare(`INSERT INTO tenants VALUES ('room','T1','Room',1,'u1'),('empty',NULL,'Empty',2,NULL)`).run()
  await db.prepare(`INSERT INTO agents (id,tenant_id,name,created_at) VALUES ('agent01','room','Agent',2)`).run()
  await db.prepare(`INSERT INTO channel_bindings VALUES ('T1','C1','agent01',3),('T1','D1','agent01',4)`).run()
})

describe("bound Slack policy", () => {
  it("retains existing access before migration and denies edits from unverified and unrelated users", async () => {
    expect((await read()).configured).toBe(false)
    expect(await slackAccess(fixture, actor, key, "dispatch")).toBe("allowed")
    expect(await (await browser("u2", { policy: selected })).json()).toEqual({ role: "restricted" })
    expect((await browser("u3")).status).toBe(403)
    expect((await read()).configured).toBe(false)
  })

  it("applies explicit selections and rejects replay, stale binding IDs and operator overrides", async () => {
    const { revision } = await read()
    expect((await save(revision, { ...selected, channelIDs: ["CUNBOUND"] })).status).toBe(400)
    expect((await save(revision, { ...selected, userIDs: [] })).status).toBe(400)
    const receipt = await save(revision, selected)
    expect(receipt.ok).toBe(true)
    expect(await read()).toEqual(await receipt.json())
    expect((await save(revision, selected)).status).toBe(409)
    expect(await slackAccess(fixture, actor, key, "intake")).toBe("allowed")
    expect(await slackAccess({ ...fixture, SLACK_ALLOWED_USERS: "U2" }, actor, key, "dispatch")).toBe("denied")
    expect(await slackAccess(fixture, { ...actor, user: "U2" }, key, "intake")).toBe("denied")
    expect(await slackAccess(fixture, { ...actor, channel: "D1" }, conversationKey(agent, "D1:dm"), "intake")).toBe("denied")
    const live = await read()
    await db.prepare("INSERT INTO channel_bindings VALUES ('T1','CNEW','agent01',5)").run()
    expect((await save(live.revision, selected)).status).toBe(409)
    expect(await slackAccess(fixture, { ...actor, channel: "CNEW" }, conversationKey(agent, "CNEW:9"), "dispatch")).toBe("denied")
  })

  it("requires current membership at dispatch and checks action identity before approval", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ok: true, members: ["U2"] }))
    try {
      expect(await slackAccess(fixture, actor, key, "dispatch")).toBe("denied")
      fetchMock.mockResolvedValueOnce(Response.json({ ok: true, members: ["U1"] }))
      expect(await slackAccess(fixture, actor, key, "dispatch")).toBe("allowed")
      fetchMock.mockResolvedValueOnce(Response.json({ ok: false }))
      expect(await slackAccess(fixture, actor, key, "dispatch")).toBe("retry")
      const dispatch = vi.fn(async () => Response.json({ ok: true }))
      await handleSlackInteraction({ type: "block_actions", team: { id: "T1" }, channel: { id: "C1" }, user: { id: "U2" },
        actions: [{ action_id: "oc_perm_once", value: JSON.stringify({ key, requestID: "p" }) }],
      }, { env: fixture, dispatch })
      expect(dispatch).not.toHaveBeenCalled()
    } finally { fetchMock.mockRestore() }
  })

  it("checks operator restrictions and the originating channel on answers even before a policy is saved", async () => {
    expect(await slackAccess({ ...fixture, SLACK_ALLOWED_USERS: "U2" }, actor, key, "approval")).toBe("denied")
    expect(await slackAccess(fixture, { ...actor, channel: "D1" }, key, "approval")).toBe("denied")
  })

  it("allows selected bound DMs only and stops admitting after a binding is replaced", async () => {
    const direct = { ...selected, channelIDs: ["D1"], allowDMs: true }
    expect((await save((await read()).revision, direct)).ok).toBe(true)
    const dm = { ...actor, channel: "D1" }
    const dmKey = conversationKey(agent, "D1:dm")
    expect(await slackAccess(fixture, dm, dmKey, "intake")).toBe("allowed")
    await db.prepare("UPDATE channel_bindings SET created_at=9 WHERE channel_id='D1'").run()
    expect(await slackAccess(fixture, dm, dmKey, "intake")).toBe("denied")
    const off: SlackPolicy = { mode: "disabled", userIDs: [], channelIDs: [], allowDMs: false }
    expect((await save((await read()).revision, off)).ok).toBe(true)
    expect(await slackAccess(fixture, actor, key, "dispatch")).toBe("denied")
  })
})

describe("workspace administrator invitation without a Slack identity", () => {
  const operator = (suffix: string, body?: object, token = "test-token", tenant = "empty") =>
    SELF.fetch(origin + "/api/tenants/" + tenant + "/workspace/" + suffix, {
      method: body ? "POST" : "GET", body: JSON.stringify(body), headers: { authorization: "Bearer " + token },
    })
  const issue = { role: "admin", email: "two@example.test", expectedRevision: "initial" }
  it("requires an operator and ownerless workspace, verified acceptance and an unexpired exact token", async () => {
    expect((await operator("invitations", issue, "mcp-token")).status).toBe(401)
    expect((await operator("invitations", issue, "test-token", "room")).status).toBe(403)
    const invitation = await operator("invitations", issue)
    expect(invitation.status).toBe(200)
    const { workspaceID, invitationID, token } = await invitation.json<{ workspaceID: string; invitationID: string; token: string }>()
    const join = (userID: string) => teamRoute(new Request(origin + "/api/workspace/accept", {
      method: "POST", body: JSON.stringify({ workspaceID, invitationID, token }),
    }), fixture, userID, agent)
    expect((await join("u3")).status).toBe(403)
    const directory = env.SETTINGS.getByName("workspace-directory:empty")
    await runInDurableObject(directory, async (_do, ctx) => {
      const record = await ctx.storage.get<{ invitations: { expiresAt: number }[] }>("team-directory")
      if (!record?.invitations[0]) throw new Error("missing invite")
      record.invitations[0].expiresAt = Date.now() - 1
      await ctx.storage.put("team-directory", record)
    })
    expect((await join("u2")).status).toBe(410)
  })
})

it("keeps workspace access independent of channel changes and rejects canceled and removed grants", async () => {
  const workspaceID = "optional"
  const viewer = "u2"
  const op = (op: string, method: string, body?: object) => SELF.fetch(origin + "/api/tenants/optional/workspace/" + op, {
    method, body: JSON.stringify(body), headers: { authorization: "Bearer test-token" },
  })
  const people = async () => (await op("members", "GET")).json<WorkspaceTeam>()
  const offer = async () => {
    const receipt = await op("invitations", "POST", {
      role: "admin", email: "two@example.test", expectedRevision: (await people()).revision,
    })
    const { token, invitationID } = await receipt.json<{token: string; invitationID: string}>()
    return { workspaceID, token, invitationID }
  }
  const join = (body: object) => teamRoute(new Request(origin + "/api/workspace/accept", {
    method: "POST", body: JSON.stringify(body),
  }), fixture, viewer, agent)
  const options = () => teamOptions({ SETTINGS: fixture.SETTINGS, TENANCY: db }, viewer)
  await db.prepare("INSERT INTO tenants VALUES ('optional','T2','Design',22,NULL)").run()
  await db.prepare("INSERT INTO agents (id,tenant_id,name,created_at) VALUES ('writer','optional','Writer',33)").run()
  await db.prepare("INSERT INTO channel_bindings VALUES ('T2','C1','writer',44)").run()
  const canceled = await offer()
  expect((await op("invitations", "DELETE", { invitationID: canceled.invitationID, expectedRevision: (await people()).revision })).ok).toBe(true)
  expect((await join(canceled)).status).toBe(403)
  const active = await offer()
  expect((await join(active)).ok).toBe(true)
  expect(await options()).toMatchObject([{ tenantID: workspaceID, role: "admin", agentID: "writer" }])
  await db.prepare("DELETE FROM channel_bindings WHERE slack_team_id='T2'").run()
  await db.prepare("UPDATE tenants SET slack_team_id=NULL WHERE id='optional'").run()
  expect(await options()).toMatchObject([{ tenantID: workspaceID, role: "admin", slack: false }])
  expect((await op("members", "DELETE", { userID: viewer, expectedRevision: (await people()).revision })).ok).toBe(true)
  expect(await options()).toEqual([])
  expect((await join(active)).status).toBe(403)
})

describe("live invitation authority", () => {
  const issue = (issuer: string) => teamRoute(new Request(origin + "/api/workspace/invitations", {
    method: "POST", body: JSON.stringify({ role: "member", email: "two@example.test", expectedRevision: "initial" }),
  }), fixture, issuer, { ...agent, tenantID: issuer })
  const send = (path: string, body: object) => teamRoute(new Request(origin + "/api/workspace/" + path, {
    method: "POST", body: JSON.stringify(body),
  }), fixture, "u2", agent)

  it.each(["disabled", "replaced"])("denies a pending invite from a %s issuer", async issuer => {
    await db.prepare('INSERT INTO "user"(id,name,email,email_verified) VALUES (?1,?1,?2,1)').bind(issuer, issuer + "@example.test").run()
    await db.prepare("INSERT INTO tenants VALUES (?1,NULL,?1,77,?1)").bind(issuer).run()
    const response = await issue(issuer)
    expect(response.status).toBe(200)
    const { workspaceID, invitationID, token } = await response.json<{ workspaceID: string; invitationID: string; token: string }>()
    const invite = { workspaceID, invitationID, token }
    expect((await send("invitations/preview", invite)).status).toBe(200)
    if (issuer === "disabled") await db.prepare('UPDATE "user" SET email_verified=0 WHERE id=?1').bind(issuer).run()
    else await db.prepare('UPDATE "user" SET created_at=created_at+1 WHERE id=?1').bind(issuer).run()
    expect((await send("invitations/preview", invite)).status).toBe(403)
    expect((await send("accept", invite)).status).toBe(403)
    expect(await teamOptions({ SETTINGS: fixture.SETTINGS, TENANCY: db }, "u2")).toEqual([])
  })

  it("checks admin-only operator bootstrap inside the ownerless directory", async () => {
    await db.prepare("INSERT INTO tenants VALUES ('bootstrap',NULL,'Bootstrap',42,NULL)").run()
    const directory = env.SETTINGS.getByName("workspace-directory:bootstrap")
    const response = await directory.fetch("https://settings/agent-access/team/invite", {
      method: "POST", body: JSON.stringify({ userID: null,
        body: { role: "member", email: "two@example.test", expectedRevision: "initial" } }),
    })
    expect(response.status).toBe(403)
  })
})
