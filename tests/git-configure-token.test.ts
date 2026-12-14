import { expect, test } from "bun:test"
import { configureGithubToken, gitCloneEnvironment } from "../src/git-clone-env"

const REAL = "ghp_real_agent_token"
const GRANT = "gpx_" + "a".repeat(64)

test("configure carries no real token when GitEgress is available", () => {
  expect(configureGithubToken(false, true, REAL)).toBeUndefined()
  expect(configureGithubToken(true, false, REAL)).toBeUndefined()
  expect(configureGithubToken(false, false, REAL)).toBe(REAL)
})

test("clone env uses the scoped grant through git.aboiteau", () => {
  const env = gitCloneEnvironment("https://github.com/acme/repo.git", GRANT, REAL)
  expect(env.GIT_CONFIG_KEY_0).toBe("url.http://git.aboiteau/.insteadOf")
  expect(env.GIT_CONFIG_VALUE_0).toBe("https://github.com/")
  expect(env.GIT_CONFIG_KEY_1).toBe("http.http://git.aboiteau/.extraheader")
  expect(env.GIT_CONFIG_VALUE_1).toContain(btoa("x-access-token:" + GRANT))
  expect(JSON.stringify(env)).not.toContain(REAL)
})

test("the no-proxy fallback is explicit and uses the real token", () => {
  const env = gitCloneEnvironment("https://github.com/acme/repo.git", undefined, REAL)
  expect(env.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader")
  expect(env.GIT_CONFIG_VALUE_0).toContain(btoa("x-access-token:" + REAL))
  expect(env.GIT_CONFIG_KEY_1).toBeUndefined()
})
