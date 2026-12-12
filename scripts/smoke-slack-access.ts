import assert from "node:assert/strict"
import type { Page, Route } from "playwright"
import type { SlackPolicy } from "../src/slack-policy"

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })

function slack() {
  let revision = 1
  let policy: SlackPolicy = { mode: "members", channelIDs: ["C123"], userIDs: [], allowDMs: false }
  const state = { stale: false, denied: false, saves: 0 }
  function handle(route: Route) {
    const request = route.request()
    assert.equal(request.headers()["x-aboiteau-agent-scope"], "scope-1")
    assert.equal(request.headers()["x-aboiteau-session-id"], "session")
    if (state.denied) return route.fulfill({ status: 403, json: {} })
    if (request.method() === "PUT") {
      assert.equal(request.headers()["x-csrf-token"], "fixture")
      const body = request.postDataJSON()
      assert.equal(body.expectedRevision, String(revision))
      if (state.stale) return route.fulfill({ status: 409, json: {} })
      policy = body.policy
      revision++
      state.saves++
    }
    return route.fulfill({ json: {
      role: "owner", teamID: "T123", revision: String(revision), configured: revision > 1,
      channels: [{ id: "C123", dm: false, allowed: true }, { id: "D234", dm: true, allowed: true }, { id: "C345", dm: false, allowed: false }],
      teamAllowed: true, userLimit: true, policy,
    } })
  }
  return { handle, state, policy: () => policy }
}

type Inspect = (page: Page, selector: string, name: string) => Promise<void>

export async function exerciseSlack(page: Page, inspect: Inspect) {
  const { handle, state, policy } = slack()
  await page.route("**/api/agent/slack-access", handle)
  await button(page, "Check Slack access").click()
  await button(page, "Edit Slack access").click()
  const check = (name: string) => page.getByRole("checkbox", { name, exact: true })
  assert(await check("C345").isDisabled())
  await page.getByRole("radio", { name: "Selected members" }).press("Space")
  const field = page.locator("#slack-member")
  await field.fill("invalid")
  await field.press("Enter")
  await page.getByText(/Enter a Slack member ID/).waitFor()
  assert(await button(page, "Review changes").isDisabled())
  await field.fill("<@U234>")
  await field.press("Enter")
  await check("Allow direct messages").press("Space")
  await check("D234").press("Space")
  await inspect(page, "#channels", "slack")
  assert(await page.getByLabel("Choose workspace").isDisabled())
  await button(page, "Review changes").press("Enter")
  const save = button(page, "Save Slack access")
  assert(await save.isDisabled())
  assert.equal(state.saves, 0)
  await page.getByRole("checkbox", { name: /I’ve reviewed/ }).press("Space")
  await save.click()
  await page.getByText("Slack access saved.").waitFor()
  assert.deepEqual(policy(), { mode: "selected", channelIDs: ["C123", "D234"], userIDs: ["U234"], allowDMs: true })
  await button(page, "Refresh Slack access").click()
  await button(page, "Edit Slack access").click()
  assert(await check("D234").isChecked())
  await page.getByRole("radio", { name: "Off", exact: true }).press("Space")
  await button(page, "Review changes").click()
  await page.getByRole("checkbox", { name: /I’ve reviewed/ }).press("Space")
  state.stale = true
  await save.click()
  await page.getByText("Unsaved draft").waitFor()
  assert.equal(state.saves, 1)
  state.denied = true
  await button(page, "Discard and reload Slack access").click()
  await button(page, "Retry Slack access").waitFor()
  assert(!(await page.locator("#channels").innerText()).includes("U234"))
}
