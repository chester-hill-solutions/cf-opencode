export const githubConnectionPath = "/api/agent/connections/github"
export const githubStartPath = githubConnectionPath + "/start"
export const githubCallbackPath = githubConnectionPath + "/callback"
export const githubCodePath = githubConnectionPath + "/code"
export type GithubConnection = {
  revision: string
  connection: { login: string; resource: string; expiresAt?: number } | null
  app?: { installURL: string }
}
export type GithubCodeConnection = {
  revision: string
  connection: { login: string; resource: string; verifiedAt: number } | null
  /** Owner opt-in for revision-bound PR evidence comments. Defaults off. */
  reviewEvidence: boolean
}
