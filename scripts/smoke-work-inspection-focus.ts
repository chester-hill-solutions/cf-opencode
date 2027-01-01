import assert from "node:assert/strict"
import type { Locator, Page } from "playwright"

export async function keyboardFocus(control: Locator) {
  assert(await control.evaluate(node => node === document.activeElement && node.matches(":focus-visible")))
}

export async function tabTo(page: Page, control: Locator) {
  await page.keyboard.press("Tab")
  await keyboardFocus(control)
}

export async function settledFocus(page: Page, target: Locator, notice?: Locator) {
  const focused = await target.elementHandle()
  assert(await focused.evaluate(node => node === document.activeElement && node.matches(":focus-visible")))
  const outcome = await notice?.elementHandle()
  const tracker = await page.evaluateHandle(() => {
    const state = { controller: new AbortController(), position: "", frames: 0 }
    const reset = () => { state.frames = 0 }
    for (const event of ["scroll", "scrollend"]) {
      document.addEventListener(event, reset, { capture: true, signal: state.controller.signal })
    }
    return state
  })
  try {
    // Playwright polls on native frames even with the app clock paused. Scrolling can
    // carry a control past the first visible frame. A stationary page emits no scrollend.
    await page.waitForFunction(({ focused, outcome, tracker }) => {
      if (!focused.isConnected || focused !== document.activeElement || !focused.matches(":focus-visible")) {
        throw new Error("Work lost keyboard focus while scrolling.")
      }
      if (outcome && !outcome.isConnected) throw new Error("The companion element disappeared while scrolling.")
      const nodes = outcome ? [focused, outcome] : [focused]
      const boxes = nodes.map(node => ({ node, rect: node.getBoundingClientRect() }))
      const visible = boxes.every(({ node, rect }) => {
        const center = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
        if (!node.contains(center)) return false
        if (!node.matches("input, label")) return rect.top >= 0 && rect.bottom <= innerHeight
        const style = getComputedStyle(node)
        const width = parseFloat(style.outlineWidth)
        if (node.matches("input") && (!node.matches(":checked") || width <= 0)) {
          throw new Error("The selected radio lost its check or focus outline.")
        }
        const edge = Math.max(0, width + parseFloat(style.outlineOffset))
        return rect.top >= edge && rect.bottom <= innerHeight - edge &&
          rect.left >= edge && rect.right <= innerWidth - edge
      })
      const position = JSON.stringify([scrollX, scrollY, ...boxes.map(box => box.rect)])
      if (!visible || position !== tracker.position) tracker.frames = 0
      tracker.position = position
      return visible && ++tracker.frames >= 5
    }, { focused, outcome, tracker })
    return focused
  } finally {
    await tracker.evaluate(state => state.controller.abort())
    await tracker.dispose()
  }
}

const draft = "Example draft"
const reason = (card: Locator) => card.getByRole("textbox", { name: "Reason for the agent (optional)", exact: true })

async function chooseReject(page: Page, card: Locator) {
  await page.keyboard.press("ArrowUp")
  assert(await card.getByRole("radio", { name: "Reject", exact: true }).isChecked())
  const input = reason(card)
  await tabTo(page, input)
  assert.equal(await input.inputValue(), "")
  return input
}

export async function unsentField(page: Page, card: Locator, field: "send" | "reason", poll: () => Promise<void>) {
  const send = card.getByRole("button", { name: "Send decision", exact: true })
  const reject = field === "reason"
  const selected = card.getByRole("radio", { name: reject ? "Reject" : "Allow once", exact: true })
  if (reject) {
    await chooseReject(page, card)
    await page.keyboard.type(draft)
    await page.keyboard.press("ArrowLeft")
    await page.keyboard.press("ArrowLeft")
  } else {
    await page.keyboard.press("Space")
    await tabTo(page, send)
  }
  const original = await (reject ? reason(card) : send).elementHandle()
  const choice = await selected.elementHandle()
  const preserved = async () => {
    assert(await original.evaluate(node => node === document.activeElement && node.matches(":focus-visible")))
    assert(await choice.evaluate(node => node.isConnected && node.matches(":checked")))
    assert(await send.isEnabled())
    if (reject) {
      assert(await original.evaluate((node, text) => node instanceof HTMLTextAreaElement &&
        node.value === text && node.selectionStart === text.length - 2 && node.selectionEnd === text.length - 2, draft))
    }
  }
  await preserved()
  await poll()
  await preserved()
  return original
}

export async function freshDecision(page: Page, card: Locator, decision: "reject" | "once") {
  if (decision === "reject") {
    await chooseReject(page, card)
    return
  }
  await page.keyboard.press("Space")
  assert(await card.getByRole("radio", { name: "Allow once", exact: true }).isChecked())
}
