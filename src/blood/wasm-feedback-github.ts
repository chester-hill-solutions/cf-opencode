export interface FeedbackGithubWasmExports {
  feedback_github_policy(out: number, capacity: number): number
  feedback_github_labels(count: number): number
  feedback_github_link(safe: number, positive: number, url: number, labels: number): number
  feedback_github_details(link: number, title: number, body: number, open: number, present: number, missing: number): number
  feedback_github_event(labeled: number, ready: number, user: number, name: number, safe: number, positive: number, issue: number): number
  feedback_github_approved(source: number, link: number, digest: number, length: number, labeled: number, ready: number): number
  feedback_github_current(title: number, body: number, number: number): number
  feedback_github_receipt(link: number, labeled: number): number
  feedback_github_write(status: number): number
  feedback_github_transient(status: number): number
  feedback_github_limited(status: number, after: number, exhausted: number): number
  feedback_github_delay(limited: number, seconds: number, resetMs: number): number
}
