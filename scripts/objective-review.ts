/** Static, local review. Only the fixed template is HTML. Receipt values are React text, never URLs or attributes. */
import { readFileSync } from "node:fs"
import { createElement as h, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { logoSvgMarkup } from "../packages/ui/src/brand"
import { handoff } from "../integrations/harness/objective-witness"
import type { PilotCheck, PilotReceipt, PilotWorker } from "../integrations/harness/objective-pilot-types"

type Field = [string, string | undefined]
const slots = ["contract", "consumer"] as const
const names = { contract: "Contract", consumer: "Consumer" }
const short = (value: string) => value?.slice(0, 12) || "Unknown"
const code = (value: string | undefined) => h("code", null, value || "Unknown")
const badge = (text: string, tone = "quiet") => h("span", { className: "badge " + tone }, text)
const line = (...items: ReactNode[]) => h("div", { className: "line" }, ...items)
const caption = (text: string) => h("p", { className: "caption" }, text)
const kicker = (text: string) => h("p", { className: "kicker" }, text)

function fields(...items: Field[]) {
  return h("dl", null, ...items.map(([label, value]) => h("div", null, h("dt", null, label), h("dd", null, code(value)))))
}

function disclosure(label: string, ...items: Field[]) {
  return h("details", null, h("summary", null, label), fields(...items))
}

function list(items: string[]) {
  return items.length ? h("ul", null, ...items.map(item => h("li", null, item))) : null
}

function exactRevision({ commit, tree }: Pick<PilotCheck, "commit" | "tree">) {
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) && tree?.length === commit.length && /^[a-f0-9]+$/.test(tree)
}

function completeCheck(check: PilotCheck) {
  return exactRevision(check) && /^[a-f0-9]{64}$/.test(check.consumerInputSHA256) && /^[a-f0-9]{64}$/.test(check.contractSHA256) && /^[a-f0-9]{64}$/.test(check.checkerSHA256)
}

function staleDependency(check: PilotCheck) {
  return check.consumerInputSHA256 !== undefined && check.consumerInputSHA256 !== check.contractSHA256
}

function observation(worker: PilotWorker, check: PilotCheck) {
  if (!/^[a-f0-9]{64}$/.test(worker.observedContractSHA256) || !/^[a-f0-9]{64}$/.test(check.contractSHA256)) return "Unknown"
  return worker.observedContractSHA256 === check.contractSHA256 ? "Input matches" : "Stale input"
}

function workerEvidence(workers: PilotWorker[], slot: PilotWorker["slot"], integration: PilotCheck) {
  const matches = workers.filter(worker => worker.slot === slot)
  const worker = matches[0]
  if (matches.length !== 1 || !worker || !exactRevision(worker) || !worker.turnID || !worker.workingBranch) {
    return "Expected a single " + slot + " receipt with a turn, branch, commit and tree."
  }
  if (observation(worker, integration) !== "Input matches") {
    return names[slot] + " needs a fresh check against the combined contract."
  }
  return undefined
}

function missingRecovery(receipt: PilotReceipt) {
  const recovered = receipt.recovered
  const contract = receipt.workers.find(worker => worker.slot === "contract")
  return !recovered || recovered.slot !== "contract" || !contract || contract.turnID !== recovered.turnID ||
    recovered.originalAdmissionCount !== 1 || recovered.oldGrantRejected !== true
}

function scopedHandoff({ coordination, workers }: PilotReceipt) {
  if (!handoff.safeParse(coordination).success) return false
  const { turns, message } = coordination
  return turns[0] !== turns[1] && message.turnID === turns[1] &&
    slots.every((slot, i) => workers.find(row => row.slot === slot)?.turnID === turns[i])
}

function currentConsumer(receipt: PilotReceipt) {
  const consumer = receipt.workers.find(worker => worker.slot === "consumer")
  return !!consumer && consumer.tree === receipt.integration.consumerTree && receipt.integration.evidence?.status === "current"
}

function incompletePilot(receipt: PilotReceipt) {
  const problems: string[] = []
  if (missingRecovery(receipt)) problems.push("Original admission and recovery need verification.")
  if (!scopedHandoff(receipt)) problems.push("The plan, worker turns or consumer handoff need verification.")
  if (!currentConsumer(receipt)) {
    problems.push("Dependency evidence is missing or stale for the current consumer.")
  }
  if (receipt.workers.length !== slots.length) problems.push("Expected exactly two worker receipts.")
  if (receipt.usage?.paidUSD !== 0 || receipt.usage.providerCalls !== 0 || receipt.usage.spendCeilingUSD !== 0) {
    problems.push("The zero-spend pilot boundary is unverified.")
  }
  return problems
}

function blockers(receipt: PilotReceipt) {
  const { integration, workers } = receipt
  const problems = [...integration.findings, ...incompletePilot(receipt)]
  if (!completeCheck(integration)) problems.push("Exact revision, contract or checker evidence is missing.")
  if (!integration.accepted && !problems.length) problems.push("The independent check did not pass.")
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(receipt.baseCommit)) problems.push("Pinned base missing.")
  if (staleDependency(integration) && !integration.findings.length) problems.push("The checked consumer input differs from the combined contract.")
  for (const slot of slots) {
    const problem = workerEvidence(workers, slot, integration)
    if (problem) problems.push(problem)
  }
  return problems
}

function jumps(receipt: PilotReceipt) {
  return h("nav", { "aria-label": "Review sections" },
    h("a", { href: "#workers" }, "Workers"),
    h("a", { href: "#combined" }, "Combined revision"),
    receipt.history.length > 0 && h("a", { href: "#history" }, "Previous checks · ", receipt.history.length),
    h("a", { href: "#recovery" }, "Recovery and usage"))
}

function overview(receipt: PilotReceipt) {
  const problems = blockers(receipt)
  return h("section", { className: "overview", "aria-labelledby": "goal" },
    kicker("Objective review"),
    h("h1", { id: "goal" }, receipt.goal),
    line(code(receipt.repository.replace(/^https:\/\/github\.com\//, "")), "Base", code(short(receipt.baseCommit)),
      h("span", { className: "spend" }, "Provider cost · ", h("strong", null, money(receipt.usage?.paidUSD)))),
    h("div", { className: "verdict " + (problems.length ? "hold" : "pass") },
      line(h("h2", null, problems.length ? "Integration blocked" : "Local checks passed"), badge("Simulated draft only")),
      problems.length ? list(problems) : h("p", null, "The recorded check applies only to the combined commit and tree below."),
      caption("Publishing remains on hold. This snapshot cannot approve a change or resume a run.")),
    jumps(receipt))
}

function workerCard(receipt: PilotReceipt, slot: PilotWorker["slot"]) {
  const worker = receipt.workers.find(value => value.slot === slot)
  const name = names[slot]
  if (!worker) return h("article", null, h("h3", null, name), badge("Missing receipt", "hold"))
  const status = slot === "consumer" && staleDependency(receipt.integration) ? "Stale at check" : observation(worker, receipt.integration)
  return h("article", null,
    line(h("h3", null, name), badge(status, status === "Input matches" ? "match" : "hold")),
    h("p", { className: "path" }, code(worker.paths.join("\n"))),
    h("p", null, "At admission · ", h("strong", null, worker.state), " · Local commit ", code(short(worker.commit))),
    status === "Stale at check" && caption("The input used for the check differed from the combined contract."),
    status === "Stale input" && h("p", null, "Observed contract ", code(short(worker.observedContractSHA256)),
      " differs from ", code(short(receipt.integration.contractSHA256)), "."),
    disclosure(name + " receipt", ["Turn ID", worker.turnID], ["Branch", worker.workingBranch],
      ["Commit", worker.commit], ["Tree", worker.tree], ["Observed contract SHA-256", worker.observedContractSHA256]))
}

function checkFields(check: PilotCheck): Field[] {
  return [["Commit", check.commit], ["Tree", check.tree], ["Contract SHA-256", check.contractSHA256],
    ["Consumer input SHA-256", check.consumerInputSHA256], ["Checker SHA-256", check.checkerSHA256],
    ["Consumer tree", check.consumerTree], ["Dependency status", check.evidence?.status],
    ["Reason", check.evidence?.reason], ["Dependency path", check.evidence?.path?.join(" → ") || "None recorded"]]
}

function integrationCard(check: PilotCheck) {
  const verdict = !completeCheck(check) ? badge("Evidence incomplete", "hold")
    : check.evidence?.status === "current" && check.accepted && !staleDependency(check) && !check.findings.length ? badge("Check passed", "pass") : badge("Check failed", "hold")
  return h("article", { className: "integration" },
    line(h("h3", { id: "combined" }, "Combined revision"), verdict),
    h("p", null, "Independent local check of the contract and consumer together."),
    fields(["Commit", check.commit], ["Tree", check.tree]),
    disclosure("Check evidence", ...checkFields(check).slice(2)))
}

function sameRevision(check: PilotCheck, current: PilotCheck) {
  return exactRevision(check) && /^[a-f0-9]{64}$/.test(check.consumerInputSHA256) && check.commit === current.commit && check.tree === current.tree
}

function history(checks: PilotCheck[], current: PilotCheck) {
  if (!checks.length) return null
  return h("section", { "aria-labelledby": "history" },
    h("h2", { id: "history" }, "Previous checks"),
    caption("Historical results apply only to the revisions shown."),
    ...checks.map(check => h("article", { className: "past" },
      line(h("h3", null, code(short(check.commit))), badge(check.accepted ? "Previously passed" : "Previously blocked"),
        staleDependency(check) && badge("Stale consumer input", "hold")),
      sameRevision(check, current) && caption("Same commit and tree as the current check. The two checks evaluated identical code."),
      list(check.findings),
      disclosure("Historical evidence", ...checkFields(check)))))
}

function recovery(receipt: PilotReceipt) {
  const recovered = receipt.recovered
  if (!recovered) return h("article", null, h("h3", null, "Receipt recovery"), badge("Unconfirmed", "hold"))
  const worker = receipt.workers.find(item => item.slot === recovered.slot)
  const matches = !!worker?.turnID && worker.turnID === recovered.turnID
  const single = matches && recovered.originalAdmissionCount === 1
  return h("article", null,
    line(h("h3", null, "Receipt recovery"), single ? badge("Same turn", "match") : badge("Unconfirmed", "hold")),
    h("p", null, "Contract turn ", code(recovered.turnID)),
    h("p", null, "Original admissions · ", recovered.originalAdmissionCount),
    h("p", null, recovered.oldGrantRejected ? "Previous grant rejected." : "Previous grant rejection unconfirmed."),
    scopedHandoff(receipt) && h("div", null,
      h("p", null, "One message reached the consumer after restart. Incorporation and model consumption remain unknown."),
      disclosure("Handoff evidence", ["Plan SHA-256", receipt.coordination.planSHA256],
        ["Consumer turn", receipt.coordination.message.turnID], ["Message digest", receipt.coordination.message.digest])),
    caption("A turn receipt identifies the queued request. No sandbox checkpoint or live resume is verified here."))
}

function money(amount: number | undefined) {
  return amount !== undefined && Number.isFinite(amount) && amount >= 0 ? "$" + amount.toFixed(2) : "Unknown"
}

function usage({ usage }: PilotReceipt) {
  return h("article", null,
    line(h("h3", null, "Provider cost"), badge("USD")),
    h("p", { className: "cost" }, money(usage?.paidUSD)),
    h("p", null, "Cost ceiling · ", money(usage?.spendCeilingUSD)),
    h("p", null, "Provider calls · ", usage?.providerCalls ?? "Unknown"),
    caption("Infrastructure cost and live usage are unknown."))
}

function objective(receipt: PilotReceipt) {
  return h("main", null,
    overview(receipt),
    h("section", { "aria-labelledby": "workers" },
      h("h2", { id: "workers" }, "Worker receipts"),
      caption(receipt.limitations[0] ?? "The turn state is the admission receipt. The Git changes come from a local fixture."),
      h("div", { className: "pair" }, ...slots.map(slot => workerCard(receipt, slot))),
      h("div", { className: "join", "aria-hidden": true }),
      integrationCard(receipt.integration)),
    history(receipt.history, receipt.integration),
    h("section", { "aria-labelledby": "recovery" },
      h("h2", { id: "recovery" }, "Recovery and usage"),
      h("div", { className: "pair" }, recovery(receipt), usage(receipt))),
    h("section", { className: "scope", "aria-labelledby": "scope" },
      h("h2", { id: "scope" }, "Pilot limits"),
      list(receipt.limitations.slice(1)),
      fields(["Run ID", receipt.runID], ["Repository", receipt.repository], ["Pinned base", receipt.baseCommit])))
}

function style() {
  const family = new URL(import.meta.resolve("@fontsource-variable/dm-sans/files/dm-sans-latin-wght-normal.woff2"))
  const font = readFileSync(family).toString("base64")
  const license = readFileSync(new URL("../LICENSE", family), "utf8")
  const css = readFileSync(new URL("./objective-review.css", import.meta.url), "utf8")
  return `/* ${license} */
@font-face { font-family: "DM Sans"; font-weight: 100 1000; src:url(data:font/woff2;base64,${font}) format("woff2") }
${css}`
}

export function renderObjectiveReview(receipt: PilotReceipt): string {
  if (receipt.kind !== "local-objective-pilot" || receipt.publication !== "simulated-only") {
    throw new Error("Review requires a local pilot receipt with simulated publication.")
  }
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Aboiteau · Local objective review</title>
<style>${style()}</style></head>
<body><header><div class="line"><span class="brand"><span aria-hidden="true">${logoSvgMarkup()}</span>aboiteau</span>
<span class="mode">Local pilot · Read only</span></div></header>
${renderToStaticMarkup(objective(receipt))}
</body></html>`
}
