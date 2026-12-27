import ts from "typescript"

type Signature = { params: number[]; results: number[] }

// Module.exports omits signatures. Read the type, function and export sections
// after engine validation. With no imports, function indices need no offset.
function signatures(bytes: Uint8Array<ArrayBuffer>) {
  const module = new WebAssembly.Module(bytes)
  if (WebAssembly.Module.imports(module).length) throw new Error("Blood Wasm must have zero imports")
  const exports = new Map<string, Signature | "memory">()
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = 8
  function uint(): number {
    let value = 0
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = data.getUint8(pos++)
      value |= (byte & 127) << shift
      if (byte < 128) return value >>> 0
    }
    throw new Error("Invalid Wasm index")
  }
  function vector<T>(read: () => T): T[] {
    return Array.from({ length: uint() }, read)
  }
  let types: Signature[] = []
  let functions: number[] = []
  const decoder = new TextDecoder()
  function readExports() {
    const count = uint()
    for (let i = 0; i < count; i++) {
      const length = uint()
      const name = decoder.decode(bytes.subarray(pos, pos + length))
      pos += length
      const kind = data.getUint8(pos++)
      const index = uint()
      if (kind === 0) {
        const type = functions[index]
        const signature = type === undefined ? undefined : types[type]
        if (!signature) throw new Error(`Missing signature: ${name}`)
        exports.set(name, signature)
      } else if (kind === 2 && name === "memory") exports.set(name, "memory")
      else throw new Error(`Unexpected Wasm export kind for ${name}`)
    }
  }
  while (pos < bytes.length) {
    const section = data.getUint8(pos++)
    const size = uint()
    const end = pos + size
    if (section === 1) {
      types = vector(() => {
        if (data.getUint8(pos++) !== 0x60) throw new Error("Expected a Wasm function type")
        return { params: vector(uint), results: vector(uint) }
      })
    }
    if (section === 3) functions = vector(uint)
    if (section === 7) readExports()
    pos = end
  }
  return exports
}

// Compiler diagnostic and single-item helpers not exposed by the TS portal.
const internal = new Set([
  "__blood_last_trap_ptr", "work_attention_label", "work_progress_label",
  "valid_branch_slot", "parse_branch_grant", "admission_failure_guidance",
])

export function checkBloodAbi(bytes: Uint8Array<ArrayBuffer>, file: string) {
  const wasm = signatures(bytes)
  const program = ts.createProgram([file], {
    strict: true, moduleResolution: ts.ModuleResolutionKind.Bundler, types: [], target: ts.ScriptTarget.ES2022,
  })
  const checker = program.getTypeChecker()
  const declaration = program.getSourceFile(file)?.statements.find(
    node => ts.isInterfaceDeclaration(node) && node.name.text === "BloodExports",
  )
  if (!declaration) throw new Error(`Missing BloodExports in ${file}`)
  function matches(type: ts.Type, code: number | undefined): boolean {
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never)) return false
    // JS numbers carry both i32 and f64. The portal also uses booleans for i32 flags.
    if (code === 0x7f && checker.isTypeAssignableTo(type, checker.getBooleanType())) return true
    return (code === 0x7f || code === 0x7c) && checker.isTypeAssignableTo(type, checker.getNumberType())
  }
  function checkMethod(name: string, type: ts.Type, actual: Signature) {
    const calls = type.getCallSignatures()
    if (!calls.length) throw new Error(`Expected method: ${name}`)
    for (const call of calls) {
      const result = call.getReturnType()
      const validResult = actual.results.length === 0
        ? result.flags & ts.TypeFlags.Void
        : actual.results.length === 1 && matches(result, actual.results[0])
      if (!validResult || actual.params.length !== call.parameters.length ||
        !call.parameters.every((p, i) => matches(checker.getTypeOfSymbol(p), actual.params[i]))) {
        throw new Error(`Blood ABI mismatch: ${name}${checker.signatureToString(call)} vs ${JSON.stringify(actual)}`)
      }
    }
  }
  const contract = checker.getTypeAtLocation(declaration)
  for (const member of contract.getProperties()) {
    const name = member.name
    const actual = wasm.get(name)
    if (!actual) throw new Error(`Missing Wasm export: ${name}`)
    wasm.delete(name)
    const type = checker.getTypeOfSymbol(member)
    if (actual === "memory") {
      if (!type.symbol || checker.getFullyQualifiedName(type.symbol) !== "WebAssembly.Memory") throw new Error("Expected memory: WebAssembly.Memory")
      continue
    }
    checkMethod(name, type, actual)
  }
  for (const name of wasm.keys()) {
    if (!internal.has(name)) throw new Error(`Undeclared Wasm export: ${name}`)
  }
}
