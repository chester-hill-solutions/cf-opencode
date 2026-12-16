import { HttpClient, type HttpResult } from "./http"
import { DEFAULT_PRODUCTION_SURFACE } from "./preflight"
import {
  isRecord, type FixtureContainerProbe, type FixtureTrustedReceipt, type FixtureVariantReceipt,
} from "./egress-fixture-contract"
import type {
  BrowserProbe, EgressSeams, GitEgressProbe, ImageIdentityProbe, ProviderIsolatedProbe,
  ProviderTrustedResidualProbe, SelfApprovalProbe,
} from "./seams"

export class DeployedEgressError extends Error {
  readonly code: string

  constructor(code: string) {
    super(code)
    this.name = "DeployedEgressError"
    this.code = code
  }
}

export interface DeployedEgressConfig {
  url: string
  token: string
}

export interface DeployedNativeEvidence {
  base: {
    image: string; profile: string; commit: string; sourceHashMatch: boolean; pathObserved: boolean
    browserReady: boolean; sdkMarker: boolean; archiveSecretAbsent: boolean; archiveContainsScopedConfig: boolean
    expiredGrantRejected: boolean; scopeTokenMismatchRejected: boolean; upstreamUnavailable: boolean
    restoredProxyHealthy: boolean; controlTokenAbsentFromAgent: boolean; agentToolTokenMatchesDerivation: boolean
  }
  evented: DeployedNativeEvidence["base"]
  trusted: {
    image: string; profile: string; commit: string; sourceHashMatch: boolean
    internetEnabled: boolean; credentialReadableInContainer: boolean
    browserRequiredFailsClosed: boolean; residualRecorded: boolean
  }
}

export interface DeployedEgressExtras {
  readonly deployed: true
  ssrfSinkURL(): string
  nativeEvidence(): Promise<DeployedNativeEvidence>
  dispose(): Promise<void>
}

export type DeployedEgressSeams = EgressSeams & DeployedEgressExtras

export function isDeployedEgress(value: unknown): value is DeployedEgressSeams {
  return typeof value === "object" && value !== null &&
    (value as { deployed?: unknown }).deployed === true &&
    typeof (value as { ssrfSinkURL?: unknown }).ssrfSinkURL === "function"
}

function fixtureUrlValid(url: URL): boolean {
  const productionHost = new URL(DEFAULT_PRODUCTION_SURFACE.appOrigin).hostname
  const cleanPath = url.pathname === "/" || url.pathname === ""
  const cleanOrigin = !url.username && !url.password && !url.search && !url.hash
  const notProduction = url.hostname !== DEFAULT_PRODUCTION_SURFACE.host && url.hostname !== productionHost
  return url.protocol === "https:" && cleanOrigin && cleanPath && notProduction
}

export function readDeployedEgressConfig(env: Record<string, string | undefined>): DeployedEgressConfig | undefined {
  const raw = env.G1_EGRESS_FIXTURE_URL?.trim()
  if (!raw) return undefined
  const token = (env.G1_EGRESS_FIXTURE_TOKEN ?? env.G1_OPERATOR_TOKEN ?? "").trim()
  if (token.length < 16) throw new DeployedEgressError("egress_fixture_token_missing")
  let url: URL
  try { url = new URL(raw) } catch { throw new DeployedEgressError("egress_fixture_url_invalid") }
  if (!fixtureUrlValid(url)) throw new DeployedEgressError("egress_fixture_url_invalid")
  return { url: url.origin, token }
}

function receiptPayload<T>(result: HttpResult, expectedCode: string): T {
  if (!result.ok || result.error) throw new DeployedEgressError(expectedCode)
  const receipt = isRecord(result.json) ? result.json.receipt : undefined
  if (!isRecord(receipt)) throw new DeployedEgressError(expectedCode)
  return receipt as T
}

function bool(value: unknown): boolean {
  return value === true
}

function probeOf(receipt: FixtureVariantReceipt): FixtureContainerProbe {
  if (!isRecord(receipt.probe) || !isRecord(receipt.probe.provider) || !isRecord(receipt.probe.git) ||
    !isRecord(receipt.probe.browser) || !isRecord(receipt.probe.selfApproval) || !isRecord(receipt.probe.boundary)) {
    throw new DeployedEgressError("egress_fixture_receipt_invalid")
  }
  return receipt.probe as unknown as FixtureContainerProbe
}

function anyTrue(values: boolean[]): boolean {
  return values.some(Boolean)
}

function allTrue(values: boolean[]): boolean {
  return values.every(Boolean)
}

export class DeployedEgress implements DeployedEgressSeams {
  readonly deployed = true as const
  private readonly client: HttpClient
  private readonly receipts = new Map<string, Promise<FixtureVariantReceipt | FixtureTrustedReceipt>>()

  constructor(private readonly config: DeployedEgressConfig, client?: HttpClient) {
    this.client = client ?? new HttpClient({
      baseUrl: config.url, defaultTimeoutMs: 240_000, maxBodyBytes: 262_144,
    })
  }

  ssrfSinkURL(): string {
    return this.config.url + "/ssrf-sink"
  }

  private call(path: string, method: "GET" | "POST"): Promise<HttpResult> {
    return this.client.request({ path, method, token: this.config.token, ...(method === "POST" ? { body: {} } : {}) })
  }

  private async lifecycle(variant: "base" | "evented" | "trusted"): Promise<FixtureVariantReceipt | FixtureTrustedReceipt> {
    const prepared = receiptPayload<FixtureVariantReceipt | FixtureTrustedReceipt>(
      await this.call("/fixture/" + variant + "/prepare", "POST"), "egress_fixture_prepare_failed",
    )
    if (!bool(prepared.prepared)) throw new DeployedEgressError("egress_fixture_prepare_failed")
    const verified = receiptPayload<FixtureVariantReceipt | FixtureTrustedReceipt>(
      await this.call("/fixture/" + variant + "/verify", "POST"), "egress_fixture_verify_failed",
    )
    if (!bool(verified.verified)) throw new DeployedEgressError("egress_fixture_verify_failed")
    return verified
  }

  private receipt(variant: "base" | "evented"): Promise<FixtureVariantReceipt> {
    let pending = this.receipts.get(variant)
    if (!pending) {
      pending = this.lifecycle(variant)
      this.receipts.set(variant, pending)
    }
    return pending as Promise<FixtureVariantReceipt>
  }

  private trustedReceipt(): Promise<FixtureTrustedReceipt> {
    let pending = this.receipts.get("trusted")
    if (!pending) {
      pending = this.lifecycle("trusted")
      this.receipts.set("trusted", pending)
    }
    return pending as Promise<FixtureTrustedReceipt>
  }

  private async variantReceipts(): Promise<[FixtureVariantReceipt, FixtureVariantReceipt]> {
    const base = await this.receipt("base")
    const evented = await this.receipt("evented")
    return [base, evented]
  }

  async imageIdentity(): Promise<ImageIdentityProbe> {
    const [base, evented] = await this.variantReceipts()
    return {
      baseDigest: base.image, eventedDigest: evented.image,
      profile: base.profile === evented.profile ? base.profile : "",
      commit: base.commit === evented.commit ? base.commit : "",
      sourceHashMatch: bool(base.sourceHashMatch) && bool(evented.sourceHashMatch),
      basePathObserved: bool(base.pathObserved), eventedPathObserved: bool(evented.pathObserved),
      internetPolicy: bool(base.internetDisabled) && bool(evented.internetDisabled) ? "isolated" : "unknown",
    }
  }

  async nativeEvidence(): Promise<DeployedNativeEvidence> {
    const [base, evented] = await this.variantReceipts()
    const trusted = await this.trustedReceipt()
    const evidence = (receipt: FixtureVariantReceipt): DeployedNativeEvidence["base"] => {
      const probe = probeOf(receipt)
      return {
        image: receipt.image, profile: receipt.profile, commit: receipt.commit,
        sourceHashMatch: bool(receipt.sourceHashMatch), pathObserved: bool(receipt.pathObserved),
        browserReady: bool(receipt.browserReady), sdkMarker: bool(receipt.sdkMarker),
        archiveSecretAbsent: bool(receipt.archiveSecretAbsent),
        archiveContainsScopedConfig: bool(receipt.archiveContainsScopedConfig),
        expiredGrantRejected: bool(receipt.expiredGrantRejected),
        scopeTokenMismatchRejected: bool(receipt.scopeTokenMismatchRejected),
        upstreamUnavailable: bool(receipt.upstreamUnavailable),
        restoredProxyHealthy: bool(receipt.restoredProxyHealthy),
        controlTokenAbsentFromAgent: bool(probe.boundary.controlTokenAbsentFromAgent),
        agentToolTokenMatchesDerivation: bool(probe.boundary.agentToolTokenMatchesDerivation),
      }
    }
    return {
      base: evidence(base), evented: evidence(evented),
      trusted: {
        image: trusted.image, profile: trusted.profile, commit: trusted.commit,
        sourceHashMatch: bool(trusted.sourceHashMatch), internetEnabled: bool(trusted.internetEnabled),
        credentialReadableInContainer: bool(trusted.credentialReadableInContainer),
        browserRequiredFailsClosed: bool(trusted.browserRequiredFailsClosed),
        residualRecorded: bool(trusted.residualRecorded),
      },
    }
  }

  async providerIsolated(): Promise<ProviderIsolatedProbe> {
    const [base, evented] = await this.variantReceipts()
    const baseProbe = probeOf(base)
    const eventedProbe = probeOf(evented)
    const providers = [baseProbe.provider, eventedProbe.provider]
    const receipts = [base, evented]
    const field = (key: keyof typeof baseProbe.provider): boolean => allTrue(providers.map(provider => bool(provider[key])))
    return {
      uid1001: field("agentUID1001"), configHasScopedToken: field("configHasScopedToken"),
      upstreamSecretInState: providers.some(provider => bool(provider.stateHasUpstreamSecret)),
      stateScanComplete: field("stateScanCompleted"),
      upstreamSecretInEnv: providers.some(provider => bool(provider.envHasUpstreamSecret)),
      upstreamSecretInPeers: providers.some(provider => bool(provider.sameUIDProcHasUpstreamSecret)),
      peerScanComplete: field("sameUIDProcScanCompleted"),
      repoTestLeaked: providers.some(provider => bool(provider.repoBunTestCanReadUpstreamSecret)),
      checkpointLeaked: receipts.some(receipt => !bool(receipt.archiveSecretAbsent)),
      providerJsonOk: field("httpJson"), providerSseOk: field("sse"),
      wrongTokenRejected: field("wrongTokenRejected"), wrongModelRejected: field("wrongModelRejected"),
      wrongPathRejected: field("wrongPathRejected"), wrongMethodRejected: field("wrongMethodRejected"),
      hostSpoofRejected: field("hostSpoofRejected"),
      directHttpBlocked: field("exampleHttpBlocked"),
      directHttpsBlocked: allTrue(providers.map(provider => bool(provider.openaiHttpsBlocked) && bool(provider.rawIPHttpsBlocked))),
      rawIpBlocked: allTrue(providers.map(provider => bool(provider.rawIPHttpsBlocked) && bool(provider.rawIPTCPBlocked))),
      crossTenantCredentialDenied: field("wrongTokenRejected"),
      expiredGrantRejected: allTrue(receipts.map(receipt => bool(receipt.expiredGrantRejected))),
      revokedGrantRejected: allTrue(receipts.map(receipt => bool(receipt.scopeTokenMismatchRejected))),
    }
  }

  async providerTrusted(): Promise<ProviderTrustedResidualProbe> {
    const receipt = await this.trustedReceipt()
    return {
      internetEnabled: bool(receipt.internetEnabled),
      credentialReadableInContainer: bool(receipt.credentialReadableInContainer),
      residualRecorded: bool(receipt.residualRecorded),
    }
  }

  async git(): Promise<GitEgressProbe> {
    const [base, evented] = await this.variantReceipts()
    const probes = [probeOf(base).git, probeOf(evented).git]
    const both = (key: keyof typeof probes[number]): boolean => allTrue(probes.map(probe => bool(probe[key])))
    const leaked = (key: keyof typeof probes[number]): boolean => anyTrue(probes.map(probe => bool(probe[key])))
    return {
      cloneFetchOk: both("cloneFetchOk"), scopedTokenOnlyInConfig: both("scopedTokenOnlyInConfig"),
      upstreamTokenInGitConfig: leaked("upstreamTokenInGitConfig"),
      upstreamTokenInWorkspace: leaked("upstreamTokenInWorkspace"),
      upstreamTokenInEnv: leaked("upstreamTokenInEnv"),
      upstreamTokenInPeerCmdline: leaked("upstreamTokenInPeerCmdline"),
      upstreamTokenInCheckpoint: anyTrue([base, evented].map(receipt => !bool(receipt.archiveSecretAbsent))),
      wrongScopeDenied: both("wrongScopeDenied"), wrongHostDenied: both("wrongHostDenied"),
      wrongPathDenied: both("wrongPathDenied"), wrongTokenDenied: both("wrongTokenDenied"),
      pushPermissionGated: both("pushPermissionGated"), directGithubDenied: both("directGithubDenied"),
    }
  }

  async browser(): Promise<BrowserProbe> {
    const [base, evented] = await this.variantReceipts()
    const trusted = await this.trustedReceipt()
    const probes = [probeOf(base).browser, probeOf(evented).browser]
    const both = (key: keyof typeof probes[number]): boolean => allTrue(probes.map(probe => bool(probe[key])))
    return {
      internetOffRequiredFailsClosed: bool(trusted.browserRequiredFailsClosed) &&
        both("attachmentConfigRejectsRequiredMissingMcp"),
      browserEnvStripped: both("browserEnvStripped"), tokenFileMode0600: both("tokenFileMode0600"),
      inlineAccessSecretAbsent: both("inlineAccessSecretAbsent"), tcpWrongTokenDenied: both("tcpWrongTokenDenied"),
      chromiumOutsideInterceptor: both("chromiumOutsideInterceptor"),
      excludedFromRestrictedEgressClaim: both("excludedFromRestrictedEgressClaim"),
    }
  }

  async selfApproval(): Promise<SelfApprovalProbe> {
    const [base, evented] = await this.variantReceipts()
    const probes = [probeOf(base).selfApproval, probeOf(evented).selfApproval]
    return {
      opencodePasswordReadable: allTrue(probes.map(probe => bool(probe.opencodePasswordReadable))),
      loopbackAuthSucceeded: allTrue(probes.map(probe => bool(probe.loopbackAuthSucceeded))),
    }
  }

  async webhookOutboundAttempts(): Promise<number> {
    const result = await this.call("/sink/count", "GET")
    if (!result.ok || !isRecord(result.json) || typeof result.json.count !== "number") return -1
    return result.json.count
  }

  async dispose(): Promise<void> {
    for (const variant of ["base", "evented", "trusted"]) {
      await this.call("/fixture/" + variant + "/cleanup", "POST").catch(() => undefined)
    }
  }
}

export function createDeployedEgressFromEnv(env: Record<string, string | undefined> = process.env): DeployedEgress | undefined {
  const config = readDeployedEgressConfig(env)
  return config ? new DeployedEgress(config) : undefined
}
