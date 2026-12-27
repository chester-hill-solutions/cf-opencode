export function workspaceReviewSummaryFilename(commit: string): string {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error("A full commit ID is required for the review summary filename.")
  return `aboiteau-review-${commit.slice(0, 12)}.txt`
}
