export const githubConnectionPath = "/api/agent/connections/github"
export type GithubConnection = { revision: string; connection: { login: string; resource: string } | null }
