import assert from "node:assert/strict"
import type { Page, Route } from "playwright"

const endpoint = "/api/agent/name/suggest"
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })
const first = "gpt-4o-mini"
const second = "gpt-6-luna"
const catalog = [{ id: first, name: "GPT-4o mini" }, { id: second, name: "GPT-6 Luna" }]

export function suggestionRoutes(active: () => { personal: boolean }) {
  let policy = { model: first, limit: 10, used: 0, version: 1, resetAt: Date.UTC(2027, 0, 1) }
  let conflict = true
  let loads = 0
  const view = () => ({ ...policy, models: loads < 2 ? [] : catalog })
  return {
    ["GET " + endpoint]: (route: Route) => {
      assert(active().personal)
      loads++
      return route.fulfill({ json: view() })
    },
    ["PUT " + endpoint]: (route: Route) => {
      assert(active().personal)
      const { model, limit, expectedVersion } = route.request().postDataJSON()
      assert.equal(expectedVersion, policy.version)
      assert.equal(policy.used, 0)
      if (conflict) {
        conflict = false
        policy.version++
        return route.fulfill({ status: 409, json: {} })
      }
      policy = { ...policy, model, limit, version: expectedVersion + 1 }
      return route.fulfill({ json: view() })
    },
    ["POST " + endpoint]: (route: Route) => {
      assert(active().personal)
      assert.deepEqual(route.request().postDataJSON(), { model: second, expectedVersion: policy.version })
      assert.equal(policy.limit, 4)
      if (++policy.used === 1) return route.fulfill({ status: 503, json: {} })
      assert(policy.used <= 4)
      return route.fulfill({ json: { name: "Suggested " + policy.used } })
    },
  }
}

export async function configureNames(page: Page) {
  const model = page.getByLabel("Name suggestion model")
  const limit = page.getByLabel("Daily attempts for this agent")
  assert.equal(await model.count(), 0)
  await button(page, "Open name suggestions").press("Enter")
  await page.getByText(/saved model isn’t available/).waitFor()
  assert(await button(page, "Suggest a name").isDisabled())
  await limit.selectOption("0")
  assert(await button(page, "Save name").isDisabled())
  await button(page, "Save suggestion settings").click()
  await page.getByText(/Suggestion settings changed/).waitFor()
  assert.equal(await limit.inputValue(), "0")
  await button(page, "Discard suggestion changes").click()
  await button(page, "Refresh suggestion settings").click()
  await model.selectOption(second)
  await limit.selectOption("0")
  await button(page, "Save suggestion settings").click()
  await page.getByText(/Suggestions off/).waitFor()
  assert(await button(page, "Suggest a name").isDisabled())
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "My manual draft")
  await limit.selectOption("4")
  await button(page, "Save suggestion settings").click()
  await page.getByText(/4 attempts left/).waitFor()
}

export async function checkNames(page: Page) {
  await button(page, "Open name suggestions").press("Enter")
  await page.getByText(/0 attempts left/).waitFor()
  assert.equal(await page.getByLabel("Name suggestion model").inputValue(), second)
  assert.equal(await page.getByLabel("Daily attempts for this agent").inputValue(), "4")
  assert(await button(page, "Suggest a name").isDisabled())
}
