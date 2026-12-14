import { expect, test } from "bun:test"
import { gitCloneEnvironment } from "../src/git-clone-env"

const REAL = "ghp_real_agent_token"
const GRANT = "gpx_" + "a".repeat(64)

test("clone env uses the scoped grant through git.aboiteau", () => {
  const env = gitCloneEnvironment("https://github.com/acme/repo.git", GRANT)
  expect(env.GIT_CONFIG_KEY_0).toBe("url.http://git.aboiteau/.insteadOf")
  expect(env.GIT_CONFIG_VALUE_0).toBe("https://github.com/")
  expect(env.GIT_CONFIG_KEY_1).toBe("http.http://git.aboiteau/.extraheader")
  expect(env.GIT_CONFIG_VALUE_1).toContain(btoa("x-access-token:" + GRANT))
  expect(JSON.stringify(env)).not.toContain(REAL)
})

test("no grant means no credential environment", () => {
  expect(gitCloneEnvironment("https://github.com/acme/repo.git", undefined)).toEqual({})
  expect(gitCloneEnvironment("https://example.com/acme/repo.git", GRANT)).toEqual({})
})
