/** Two synthetic origins, a sandbox proxy, and the exact document returned by resources/read. No remote traffic. */
import assert from "node:assert/strict"
import { chromium, type Page } from "playwright"
import { statusDocument } from "../src/branch-status-document"

const host = "https://host.invalid"
const proxy = "https://proxy.invalid"
const endpoint = new URL("https://worker.invalid/mcp/branches?never=exposed")
const hash = "f".repeat(64)
const conversation = "tenant:fixture:agent:helper:branch:" + hash + ":checks"
const link = endpoint.origin + "/workspace/?" + new URLSearchParams({ conversation, turn: "turn_1" })
const receipt = {
  slot: "checks", status: "claimed", turn: { id: "turn_1", state: "running", progress: "tool_observed", attention: "approval" },
  recovery: { checkpointPending: true }, workURL: link, workingBranch: "aboiteau/" + hash + "/checks", expectedBaseCommit: "b".repeat(40),
}
const version = "2026-01-26"
const capabilities = { serverTools: {}, openLinks: {} }
const frame = (page: Page) => page.frameLocator("#proxy").frameLocator("#view")
const proxyPage = `<!doctype html><style>body{margin:0}iframe{width:100%;height:100vh;border:none}</style>
<script>
  let view;
  window.addEventListener("message", e => {
    if (e.source === parent && e.origin === "https://host.invalid") {
      if (e.data.method === "ui/notifications/sandbox-resource-ready" && !view) {
        view = document.createElement("iframe");
        view.id = "view";
        view.sandbox = "allow-scripts";
        view.srcdoc = e.data.params.html;
        document.body.append(view);
      } else if (!e.data.method?.startsWith("ui/notifications/sandbox-")) view?.contentWindow.postMessage(e.data, "*");
    } else if (e.source === view?.contentWindow && !e.data.method?.startsWith("ui/notifications/sandbox-")) {
      parent.postMessage(e.data, "https://host.invalid");
    }
  });
  parent.postMessage({ jsonrpc:"2.0", method:"ui/notifications/sandbox-proxy-ready" }, "https://host.invalid");
</script>`

async function post(page: Page, message: object) {
  await page.evaluate(({ message, proxy }) => {
    const target = document.querySelector<HTMLIFrameElement>("#proxy")?.contentWindow
    if (!target) throw new Error("Missing sandbox proxy")
    target.postMessage({ jsonrpc: "2.0", ...message }, proxy)
  }, { message, proxy })
}

async function next(page: Page, method: string) {
  const locator = page.locator('pre[data-method="' + method + '"]').first()
  await locator.waitFor({ state: "attached" })
  const packet = await locator.evaluate(node => { node.remove(); return node.textContent })
  return JSON.parse(packet ?? "{}")
}

async function launch(page: Page, features: object, current = receipt) {
  await page.goto(host)
  await page.evaluate((proxy) => {
    document.body.style.margin = "0"
    const sandbox = document.createElement("iframe")
    sandbox.id = "proxy"
    sandbox.setAttribute("sandbox", "allow-scripts allow-same-origin")
    sandbox.style.cssText = "width:100%;height:95vh;border:none"
    window.addEventListener("message", e => {
      if (e.source !== sandbox.contentWindow || e.origin !== proxy) return
      if (e.data.method === "ui/notifications/size-changed") return
      const packet = document.createElement("pre")
      packet.hidden = true
      packet.dataset.method = e.data.method ?? "reply"
      packet.textContent = JSON.stringify(e.data)
      document.body.append(packet)
    })
    sandbox.src = proxy
    document.body.append(sandbox)
  }, proxy)
  await next(page, "ui/notifications/sandbox-proxy-ready")
  await post(page, { method: "ui/notifications/sandbox-resource-ready", params: { html: statusDocument(endpoint) } })
  const init = await next(page, "ui/initialize")
  assert.equal(init.params.protocolVersion, version)
  assert.deepEqual(init.params.appCapabilities, { availableDisplayModes: ["inline"] })
  await post(page, { id: init.id, result: { protocolVersion: version, hostCapabilities: features, hostContext: { theme: "light" } } })
  await next(page, "ui/notifications/initialized")
  await post(page, { method: "ui/notifications/tool-input", params: { arguments: { slot: receipt.slot } } })
  await post(page, { method: "ui/notifications/tool-result", params: { structuredContent: current } })
  await frame(page).getByText("Tool activity recorded").waitFor()
  await frame(page).getByText("Aboiteau branch · Read only").waitFor()
  assert.equal(await page.locator("pre").count(), 0, "Loading must never request work or open a link")
}

async function verify(page: Page) {
  await launch(page, capabilities)
  const view = frame(page)
  await view.getByText("Waiting for approval in Work.").waitFor()
  await view.getByText("Checkpoint and revision").press("Enter")
  await view.getByText("Pending", { exact: true }).waitFor()
  assert(await view.locator("body").evaluate(node => node.scrollWidth <= node.clientWidth))
  await view.getByRole("button", { name: "Open in Work" }).click()
  const open = await next(page, "ui/open-link")
  assert.deepEqual(open.params, { url: link })
  await post(page, { id: open.id, error: { code: -32000, message: "Not approved" } })
  await view.getByText(/declined the link/).waitFor()
  const refresh = view.getByRole("button", { name: "Refresh status" })
  await refresh.click()
  const call = await next(page, "tools/call")
  assert.deepEqual(call.params, { name: "branch_status", arguments: { slot: "checks" } })
  assert(await refresh.isDisabled())
  const updated = { ...receipt, turn: { ...receipt.turn, state: "completed", progress: "completed", attention: null } }
  await post(page, { id: call.id, result: { structuredContent: updated } })
  await view.locator("#state").getByText("Completed", { exact: true }).waitFor()
  await refresh.click()
  const retry = await next(page, "tools/call")
  await post(page, { id: retry.id, result: { structuredContent: { ...receipt, turn: { ...receipt.turn, id: "other" } } } })
  await view.getByText(/turn changed/).waitFor()
  assert(await refresh.isHidden())
}

async function negatives(page: Page) {
  await launch(page, {})
  const view = frame(page)
  await page.evaluate(() => window.frames[0]?.frames[0]?.postMessage({
    jsonrpc: "2.0", method: "ui/notifications/tool-cancelled", params: {},
  }, "*"))
  await post(page, { method: "ui/notifications/host-context-changed", params: { theme: "dark" } })
  await view.locator('html[style*="dark"]').waitFor()
  assert(await view.getByText("Tool activity recorded").isVisible())
  assert.equal(await view.getByRole("button").count(), 0)
  await post(page, { method: "ui/resource-teardown", id: 33, params: { reason: "test" } })
  assert.deepEqual(await next(page, "reply"), { jsonrpc: "2.0", id: 33, result: {} })
  await view.getByText("View closed.").waitFor()
  for (const workURL of [link.replace(endpoint.origin, "https://foreign.invalid"), link + "&key=danger", "javascript:alert(1)"]) {
    await launch(page, capabilities, { ...receipt, workURL })
    assert(await view.locator("#open").isHidden())
  }
  await view.getByRole("button", { name: "Refresh status" }).click()
  const call = await next(page, "tools/call")
  await post(page, { id: call.id, error: { code: -32000, message: "Grant revoked" } })
  await view.getByText(/Status unavailable/).waitFor()
  assert(!(await view.locator("body").textContent())?.includes("turn_1"))
  assert.equal(await view.getByRole("button").count(), 0)
}

const browser = await chromium.launch({ channel: Bun.env.PLAYWRIGHT_CHANNEL })
try {
  for (const width of [1280, 375, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 760 } })
    const unexpected: string[] = []
    page.setDefaultTimeout(5000)
    page.on("pageerror", err => unexpected.push(err.message))
    await page.route("**/*", route => {
      const url = route.request().url()
      if (url === host + "/") return route.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" })
      if (url === proxy + "/") return route.fulfill({ contentType: "text/html", body: proxyPage })
      unexpected.push(url)
      return route.abort()
    })
    await verify(page)
    if (width === 320) await negatives(page)
    assert.deepEqual(unexpected, [])
    await page.close()
    console.log("PASS sandboxed branch status at " + width + "px")
  }
} finally { await browser.close() }
