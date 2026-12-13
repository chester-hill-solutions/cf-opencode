import assert from "node:assert/strict"
import type { Page, Route } from "playwright"
import { githubConnectionPath } from "../src/agent-github-contract"

const repository = "https://github.com/test/project"
const token = "github_pat_" + "notasecret".repeat(7)

export function githubFixture() {
  let current = { revision: "initial", connection: null as { login: string; resource: string } | null }
  let fail = true
  const save = async (route: Route) => {
    const body = route.request().postDataJSON()
    assert.deepEqual(body, { expectedRevision: current.revision, token, repository })
    if (fail) {
      fail = false
      return route.fulfill({ status: 422, json: { error: token } })
    }
    current = { revision: crypto.randomUUID(), connection: { login: current.connection ? "second" : "first", resource: "test/project" } }
    return route.fulfill({ json: current })
  }
  return {
    ["GET " + githubConnectionPath]: (route: Route) => route.fulfill({ json: current }),
    ["PUT " + githubConnectionPath]: save,
    ["POST " + githubConnectionPath]: (route: Route) => {
      assert.deepEqual(route.request().postDataJSON(), { expectedRevision: current.revision })
      if (current.connection?.login === "second") return route.fulfill({ status: 409, json: { error: token } })
      return route.fulfill({ json: { revision: current.revision, accessible: true } })
    },
    ["DELETE " + githubConnectionPath]: (route: Route) => {
      assert.deepEqual(route.request().postDataJSON(), { expectedRevision: current.revision })
      current = { revision: crypto.randomUUID(), connection: null }
      return route.fulfill({ json: current })
    },
  }
}

export async function githubJourney(page: Page, snapshot: (page: Page, name: string) => Promise<void>) {
  const panel = page.locator("#github")
  const press = (name: string) => panel.getByRole("button", { name, exact: true }).press("Enter")
  const secret = panel.getByLabel("Fine-grained GitHub token")
  await press("View GitHub connection")
  await press("Connect GitHub")
  assert(await page.getByLabel("Choose agent").isDisabled())
  await panel.getByLabel("Repository to check").fill(repository)
  assert.equal(await secret.getAttribute("type"), "password")
  await secret.fill(token)
  await secret.press("Enter")
  await panel.getByText(/GitHub rejected/).waitFor()
  assert.equal(await secret.inputValue(), "")
  assert(!await panel.innerText().then(value => value.includes(token)))
  await snapshot(page, "github-connect")
  await secret.fill(token)
  await press("Verify and connect")
  await panel.getByText("@first").waitFor()
  await press("Check repository access")
  await panel.getByText(/GitHub returned/).waitFor()
  await snapshot(page, "github-check")
  await page.reload()
  await press("View GitHub connection")
  await panel.getByText("@first").waitFor()
  await press("Replace connection")
  await secret.fill(token)
  await press("Confirm replacement")
  await panel.getByText("@second").waitFor()
  await press("Check repository access")
  await panel.getByText(/Refresh the connection/).waitFor()
  assert.equal(await panel.getByText("@second").count(), 0)
  await press("View GitHub connection")
  await press("Disconnect GitHub")
  await press("Cancel")
  await press("Disconnect GitHub")
  await press("Confirm disconnect")
  await panel.getByText(/Disconnected\./).waitFor()
  assert(!await page.evaluate(() => JSON.stringify([sessionStorage, localStorage, document.body.innerText]).includes("github_pat_")))
}
