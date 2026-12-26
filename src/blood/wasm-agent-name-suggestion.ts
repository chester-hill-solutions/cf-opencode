export enum SuggestMethod { Other, Get, Put, Post }
export enum Submission { Request, Default, Policy }
export enum Reservation { Read = 1, Approved, Unapproved, Unavailable = 503 }
export enum Outcome { Policy = 1, Infer, Stale = 409, Limited = 429, Unavailable = 503 }
export type SuggestError = 400 | 409 | 429 | 503

export interface AgentNameSuggestionWasmExports {
  suggest_method(pointer: number, length: number): SuggestMethod
  suggest_submission(method: SuggestMethod, empty: number): Submission
  suggest_credential(managed: number, active: number): number
  suggest_quota(method: SuggestMethod, current: number, live: number): Reservation
  suggest_result(method: SuggestMethod, ok: number, status: number, current: number): Outcome
  suggest_error(status: SuggestError, out: number, length: number): number
  suggest_payload(pointer: number, length: number, out: number, capacity: number): number
  suggest_completion(choices: number, stopped: number, text: number): number
  suggest_words(pointer: number, length: number, echoesKey: number): number
}
