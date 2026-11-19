import type { ProbeObservation } from "./workspace-credentials"

export interface CredentialProbe {
  service: string
  probe(input: { secret: string; baseUrl: string; fetch: typeof fetch }): Promise<ProbeObservation>
}

export const PROBES: readonly CredentialProbe[] = []

export function probeFor(service: string): CredentialProbe | undefined {
  return PROBES.find((probe) => probe.service === service)
}
