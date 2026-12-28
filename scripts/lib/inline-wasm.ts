/**
 * Inline emitted `.wasm` bundle assets as data: URLs inside the entry source.
 *
 * Bun.build writes a `import wasm from "./x.wasm"` as a separate asset plus a
 * path string. Bundles that are embedded as one JS string (probe sources, the
 * packaged workspace host) need the bytes in that same string; the Blood loader
 * reads a data: URL through fetch just like a file or HTTP URL.
 */
export interface BundledArtifact {
  kind: string
  path: string
  text(): Promise<string>
  arrayBuffer(): Promise<ArrayBuffer>
}

export async function inlineWasmAssets(outputs: BundledArtifact[]): Promise<{ entry: BundledArtifact; source: string }> {
  const entry = outputs.find((output) => output.kind === "entry-point")
  if (!entry) throw new Error("Bundle has no entry point")
  let source = await entry.text()
  for (const output of outputs) {
    if (output === entry) continue
    if (!output.path.endsWith(".wasm")) throw new Error(`Unexpected bundle output: ${output.path}`)
    const base64 = Buffer.from(await output.arrayBuffer()).toString("base64")
    const dataUrl = `data:application/wasm;base64,${base64}`
    const quotedPath = JSON.stringify(output.path)
    if (!source.includes(quotedPath)) throw new Error(`Bundle output is not referenced: ${output.path}`)
    source = source.replaceAll(quotedPath, JSON.stringify(dataUrl))
  }
  return { entry, source }
}
