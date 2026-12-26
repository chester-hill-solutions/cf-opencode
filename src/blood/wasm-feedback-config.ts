export interface FeedbackConfigWasmExports {
  feedback_slug(pointer: number, length: number): number
  feedback_token(length: number, alphabet: number, collision: number): number
  feedback_verification(authenticated: number, publicRead: number): number
  feedback_origin(https: number, root: number): number
  feedback_agent(pointer: number, length: number): number
  feedback_reporter(pointer: number, length: number): number
  feedback_listed(key: number, length: number, csv: number, csvLength: number): number
  feedback_ready(repository: number, github: number, report: number, tool: number, origin: number): number
  feedback_missing(repository: number, github: number, report: number, origin: number, out: number, capacity: number): number
  feedback_not_opted_in(optedIn: number, complete: number): number
}
