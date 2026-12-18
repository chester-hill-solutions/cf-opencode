import { resolve } from "node:path"
import { rehearseSystemdActivation } from "./activation"

const [, , bundle, extra] = process.argv
if (!bundle || extra !== undefined || process.platform !== "linux" || process.getuid?.() === 0)
  throw new Error("Run unprivileged on Linux: activate.ts BUNDLE")
const result = await rehearseSystemdActivation(resolve(bundle))
console.log(JSON.stringify(result))
