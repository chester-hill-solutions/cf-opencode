/** Pure helpers for Git credential placement; worker-agnostic for tests. */
export function gitCloneEnvironment(repo: string, proxyToken: string | undefined, fallbackToken: string): Record<string, string> {
  if (!/^https:\/\/github\.com\//.test(repo)) return {}
  if (proxyToken) {
    const encoded = Buffer.from(`x-access-token:${proxyToken}`).toString("base64")
    return {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "url.http://git.aboiteau/.insteadOf",
      GIT_CONFIG_VALUE_0: "https://github.com/",
      GIT_CONFIG_KEY_1: "http.http://git.aboiteau/.extraheader",
      GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${encoded}`,
    }
  }
  if (!fallbackToken) return {}
  const encoded = Buffer.from(`x-access-token:${fallbackToken}`).toString("base64")
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${encoded}`,
  }
}

/** Only an explicit no-proxy runtime keeps the real token in /configure. */
export function configureGithubToken(skipCredentials: boolean, proxyAvailable: boolean, token: string | undefined): string | undefined {
  return skipCredentials || proxyAvailable ? undefined : token
}
