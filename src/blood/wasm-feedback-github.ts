export interface FeedbackGithubWasmExports {
  feedback_github_policy(out: number, capacity: number): number
  feedback_github_approved(source: number, link: number, digest: number, length: number, labeled: number, ready: number): number
  feedback_github_current(title: number, body: number, number: number): number
  feedback_github_receipt(link: number, labeled: number): number
  feedback_github_write(status: number): number
  feedback_github_transient(status: number): number
  feedback_github_limited(status: number, after: number, exhausted: number): number
  feedback_github_delay(limited: number, seconds: number, resetMs: number): number
}
