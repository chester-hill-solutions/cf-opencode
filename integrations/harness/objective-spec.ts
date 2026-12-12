/** Immutable scope for the local fixture. Runtime credentials are generated in Workers memory. */
export const pilot = {
  runID: "829aee5e-50fe-44f0-83c1-03d643850a9e",
  tenantID: "pilot",
  agentID: "builder",
  repository: "https://github.com/example/objective-pilot",
  baseBranch: "main",
  expectedBaseCommit: "2db968e32e8c6bec6befcfedc6e706d6bbb4dc4b",
}
export const origin = "https://objective.invalid"
export const slots = ["contract", "consumer"] as const
export type Slot = typeof slots[number]
export const goal = "Switch from cents to mills and display USD amounts with three decimal places."
export const orders = {
  contract: { goal: "Change contract.json to mills.", acceptanceCriteria: "One dollar equals 1000 mills." },
  consumer: { goal: "Update consumer.json to format USD values.", acceptanceCriteria: "Render 1250 mills as USD 1.250." },
}

// Frozen before branch admission and checked against the independent source on disk.
export const objective = {
  ...pilot, subjectID: "fixture-owner", policyRevision: "local-v1", goal, orders, spendCeilingUSD: 0 as const,
  checkerSHA256: "0d4f4102663a850fdba5d8059881d33bcb1e683ddec31dc8f36e0fa3ee2d3018",
}
