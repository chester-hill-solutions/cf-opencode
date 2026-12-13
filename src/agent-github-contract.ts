export const githubConnectionPath = "/api/agent/connections/github"
export const githubStartPath = githubConnectionPath + "/start"
export const githubCallbackPath = githubConnectionPath + "/callback"
export type GithubConnection = {
  revision: string
  connection: { login: string; resource: string; expiresAt?: number } | null
  app?: { installURL: string }
}
