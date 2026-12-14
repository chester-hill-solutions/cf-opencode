/** Git credential placement for the scoped egress proxy. No real-token path. */
export function gitCloneEnvironment(repo: string, proxyToken: string | undefined): Record<string, string> {
  if (!/^https:\/\/github\.com\//.test(repo) || !proxyToken) return {}
  const encoded = Buffer.from(`x-access-token:${proxyToken}`).toString("base64")
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "url.http://git.aboiteau/.insteadOf",
    GIT_CONFIG_VALUE_0: "https://github.com/",
    GIT_CONFIG_KEY_1: "http.http://git.aboiteau/.extraheader",
    GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${encoded}`,
  }
}
