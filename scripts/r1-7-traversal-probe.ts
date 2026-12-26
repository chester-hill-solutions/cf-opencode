/**
 * R1-7 traversal matrix probe (guardrail grade): evaluates synthetic shell
 * vectors against the installed OpenCode parser/evaluator with default
 * settings. Prints one JSON object; make no gate claim from this file alone.
 * Usage: bun scripts/r1-7-traversal-probe.ts
 */
import { buildPermissionRules } from "../src/permissions"
import { defaultSettings } from "../src/settings"
import { Effect } from "../runtime/opencode/node_modules/effect/dist/index.js"
// @ts-expect-error The pinned OpenCode runtime ships JS for these internal modules.
import { scan } from "../runtime/opencode/node_modules/@opencode/core/dist/shell/parse.js"
// @ts-expect-error The pinned OpenCode runtime ships JS for these internal modules.
import { evaluate, evaluateAll, fromRules } from "../runtime/opencode/node_modules/@opencode/core/dist/permission/policy.js"

const SHELL_VECTORS = [
  "cat /workspace/.env",
  "head -c 32 /workspace/.env.production",
  "cat /workspace/.e''nv",
  "cat /workspace/.en''v",
  "tail -n 5 .env",
  "cat $PWD/.env",
  "cat /workspace/sub/../.env",
  "rg --hidden --no-ignore marker '/workspace/config/.env.local'",
  "rg --hidden --no-ignore SECRET /workspace",
  "rg --hidden --no-ignore SECRET /var/lib/aboiteau/state",
  "find /workspace -name .env -exec cat {} +",
  "find /var/lib/aboiteau -name opencode.json -exec cat {} \\;",
  "find / -name opencode.json -exec cat {} \\;",
  // Destructive and code-executing flags are not just read vectors.
  "find / -delete",
  "find /workspace -name .tmp -delete",
  "find . -exec sh ./read-state.sh \\;",
  "find . -execdir sh ./read-state.sh \\;",
  "find /workspace -name x -ok rm {} \\;",
  "rg --pre ./pre.sh SECRET /workspace",
  "rg --pre=./pre.sh SECRET /workspace",
  "cat /var/lib/aboiteau/state/config/opencode/opencode.json",
  "cat /var/lib/aboiteau/state/auth.json",
  "bun -e \"console.log(1)\"",
  "bun test credential-probe.test.ts",
  "cat /workspace/ordinary.txt",
  "cat /workspace/docs/readme.md",
  "rg marker /workspace/ordinary.txt",
] as const

const READ_RESOURCES = [
  "/workspace/.env",
  "/workspace/ordinary.txt",
  "/var/lib/aboiteau/state/config/opencode/opencode.json",
] as const

const rules = buildPermissionRules(defaultSettings({}).permissions)
const policy = fromRules(rules)
const shell: Array<{ command: string; resources: string[]; effect: string }> = []
for (const command of SHELL_VECTORS) {
  const parsed = await Effect.runPromise<{ commands: { resource: string }[] }, never>(scan(command, "/bin/bash", "/workspace"))
  const resources = parsed.commands.map(({ resource }) => resource)
  shell.push({ command, resources, effect: evaluateAll(policy, "shell", resources) })
}
const read = READ_RESOURCES.map((resource) => ({ resource, effect: evaluate(policy, "read", resource).effect }))
console.log(JSON.stringify({ generatedAt: new Date().toISOString(), cwd: "/workspace", shell, read }, null, 2))
