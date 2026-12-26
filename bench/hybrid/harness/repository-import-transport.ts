import type { RepositoryCloneEnvironment, RepositoryGitRunner } from "../../../workspace-repository"

function redirectedArguments(args: string[], repository: string, destination: string): string[] {
  return args.map(argument => argument === repository ? destination : argument)
}

function transportEnvironment(
  isClone: boolean,
  git: URL,
  cloneEnvironment: RepositoryCloneEnvironment | undefined,
): Record<string, string | undefined> {
  const environment: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: "/nonexistent",
    LANG: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: isClone ? "http" : "",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_CONFIG_COUNT: "0",
  }
  if (!isClone || !cloneEnvironment) return environment
  const proxy = cloneEnvironment.GIT_CONFIG_KEY_0 === "url.http://git.aboiteau/.insteadOf"
  const headerKey = proxy ? cloneEnvironment.GIT_CONFIG_KEY_1 : cloneEnvironment.GIT_CONFIG_KEY_0
  const headerValue = proxy ? cloneEnvironment.GIT_CONFIG_VALUE_1 : cloneEnvironment.GIT_CONFIG_VALUE_0
  if (headerKey !== "http.http://git.aboiteau/.extraheader" && headerKey !== "http.https://github.com/.extraheader") {
    throw new Error("Unexpected clone credential scope")
  }
  environment.GIT_CONFIG_COUNT = "1"
  environment.GIT_CONFIG_KEY_0 = `http.${git.origin}/.extraheader`
  environment.GIT_CONFIG_VALUE_0 = headerValue
  return environment
}

async function runLoopbackGit(args: string[], cwd: string, environment: Record<string, string | undefined>): Promise<string> {
  const child = Bun.spawn(["git", "--no-pager", "--no-optional-locks", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: environment,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 30_000,
  })
  const [status, output] = await Promise.all([child.exited, new Response(child.stdout).text()])
  if (status !== 0) throw new Error("Loopback Git transport refused the clone")
  return output.trim()
}

export function loopbackGitRunner(loopbackURL: string, repository: string): RepositoryGitRunner {
  const git = new URL(loopbackURL)
  if (git.protocol !== "http:" || git.hostname !== "127.0.0.1" || git.pathname !== "/fixture/private.git") {
    throw new Error("Expected the private loopback Git fixture")
  }

  // Redirect only the canonical clone target and its one-shot scoped header.
  // An absent or incorrect header from the production Git host reaches the fixture as such.
  return (args, cwd, cloneEnvironment) => {
    const isClone = args.includes("clone")
    const redirected = isClone ? redirectedArguments(args, repository, git.href) : args
    return runLoopbackGit(redirected, cwd, transportEnvironment(isClone, git, cloneEnvironment))
  }
}
