export const nativeMarker = "// generated in the native workspace\n"
export const lightMarker = "// reviewed in the lightweight workspace\n"
export const generatedBytes = [0, 255, 128, 13, 10, 0]
export const nativeTest = [
  'import { test, expect } from "bun:test"',
  'import { appendFile, chmod, readFile, stat, unlink, writeFile } from "node:fs/promises"',
  'test("generate repository outputs", async () => {',
  '  await appendFile("src/index.ts", ' + JSON.stringify(nativeMarker) + ')',
  '  await chmod("src/index.ts", 0o755)',
  '  await unlink("src/cli.ts")',
  '  await writeFile("payload.bin", Uint8Array.from(' + JSON.stringify(generatedBytes) + '))',
  // Keep the machine alive while the other program reads and queues its write.
  '  await Bun.sleep(14000)',
  '  expect([...await readFile("payload.bin")]).toEqual(' + JSON.stringify(generatedBytes) + ')',
  '  expect((await stat("src/index.ts")).mode & 0o777).toBe(0o755)',
  '}, 30000)',
  '',
].join("\n")
