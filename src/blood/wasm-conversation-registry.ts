export enum RegistryStep {
  Summary = 1, Full, Post, Delete, Retain, Verify,
  Missing = 400, Unsupported = 405,
}

export interface ConversationRegistryWasmExports {
  registry_route(get: number, post: number, list: number, scoped: number):
    RegistryStep.Summary | RegistryStep.Full | RegistryStep.Post | RegistryStep.Unsupported
  registry_write(key: number, remove: number, supplied: number):
    RegistryStep.Missing | RegistryStep.Delete | RegistryStep.Retain | RegistryStep.Verify
  registry_order(delta: number): number
  registry_fields(label: number, out: number, length: number): number
  registry_layout(out: number, length: number): number
}
