/**
 * The agent-facing half of a secret request.
 *
 * `request` starts a loopback page, publishes it through OpenTunnel and returns
 * the URL immediately, so the agent can show it before the human acts. The
 * agent later calls `status` with the request id; the status waits briefly for a
 * submission and reports the receipt. The plaintext never travels through this
 * module: the intake writes it to the vault and reports only the key.
 */

import {
  createSecretIntake,
  type SecretIntake,
  type SecretIntakeResult,
  type SecretIntakeTicket,
} from "@chester-hill-solutions/vault/request";
import type { SecretReader, SecretWriter } from "@chester-hill-solutions/vault/core";
import type { SecretTunnel, TunnelRoute } from "./tunnel.ts";

export type SecretRequestStatus = "pending" | "received" | "cancelled" | "expired" | "unknown";

export interface PendingSecretRequest {
  requestID: string;
  url: string;
  expiresAt: string;
  key: string;
  status: "pending";
}

export interface SecretRequestState {
  requestID: string;
  status: SecretRequestStatus;
  key?: string;
  workspaceId?: string;
  receivedAt?: string;
}

export interface LoopbackServer {
  port: number;
  stop(force?: boolean): void;
}

export interface SecretRequestInput {
  key: string;
  label: string;
  hint?: string;
  ttlSeconds?: number;
}

export interface SecretRequestHostOptions {
  vault: Pick<SecretWriter, "setSecret"> & Pick<SecretReader, "getSecret">;
  workspaceId: string;
  tunnel?: SecretTunnel;
  /** Permit a loopback-only URL when no tunnel is configured. Tests and local use. */
  allowLoopback?: boolean;
  appName?: string;
  ttlSeconds?: number;
  now?: () => number;
  randomBytes?: (size: number) => Uint8Array;
  serve?: (fetch: (request: Request) => Promise<Response>) => LoopbackServer;
}

export interface SecretRequestHost {
  request(input: SecretRequestInput): Promise<PendingSecretRequest>;
  status(input: { requestID: string; waitSeconds?: number }): Promise<SecretRequestState>;
  close(): Promise<void>;
}

interface ActiveRequest {
  ticket: SecretIntakeTicket;
  key: string;
  server: LoopbackServer;
  route?: TunnelRoute;
  watcher?: ReturnType<typeof setInterval>;
  waiters: Array<() => void>;
}

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_ACTIVE = 4;
const DEFAULT_TTL_SECONDS = 600;
const DEFAULT_WAIT_SECONDS = 20;
const MAX_WAIT_SECONDS = 120;
const SETTLED_RETENTION_MS = 10 * 60_000;
const CLEANUP_GRACE_MS = 1_500;
const WATCH_INTERVAL_MS = 500;

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(Number.isFinite(value) ? value : minimum, minimum), maximum);
}

function defaultServe(fetch: (request: Request) => Promise<Response>): LoopbackServer {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  return { port: server.port ?? 0, stop: (force = true) => server.stop(force) };
}

function timer(callback: () => void, ms: number): ReturnType<typeof setTimeout> {
  const handle = setTimeout(callback, ms);
  (handle as { unref?: () => void }).unref?.();
  return handle;
}

function validateRequest(input: SecretRequestInput): void {
  if (!KEY_PATTERN.test(input.key)) {
    throw new Error("Secret key must start with a letter or digit and use only letters, digits, dot, colon, underscore or dash.");
  }
  if (!input.label || input.label.length > 200) throw new Error("Secret request label must be 1–200 characters.");
  if (input.hint !== undefined && input.hint.length > 300) throw new Error("Secret request hint must be at most 300 characters.");
}

function stateOf(requestID: string, result: SecretIntakeResult): SecretRequestState {
  if (result.receipt) {
    return {
      requestID,
      status: "received",
      key: result.receipt.key,
      workspaceId: result.receipt.workspaceId,
      receivedAt: result.receipt.receivedAt,
    };
  }
  return { requestID, status: result.stage };
}

class SecretRequestSession implements SecretRequestHost {
  private readonly vault: SecretRequestHostOptions["vault"];
  private readonly workspaceId: string;
  private readonly tunnel: SecretTunnel | undefined;
  private readonly allowLoopback: boolean;
  private readonly defaultTtlSeconds: number;
  private readonly serve: NonNullable<SecretRequestHostOptions["serve"]>;
  private readonly intake: SecretIntake;
  private readonly now: () => number;
  private readonly active = new Map<string, ActiveRequest>();
  private readonly settled = new Map<string, SecretRequestState>();
  private readonly settledAt = new Map<string, number>();

  constructor(options: SecretRequestHostOptions) {
    this.vault = options.vault;
    this.workspaceId = options.workspaceId;
    this.tunnel = options.tunnel;
    this.allowLoopback = options.allowLoopback ?? false;
    this.defaultTtlSeconds = clamp(options.ttlSeconds ?? DEFAULT_TTL_SECONDS, 60, 3_600);
    this.serve = options.serve ?? defaultServe;
    this.now = options.now ?? Date.now;
    this.intake = createSecretIntake({
      write: options.vault,
      appName: options.appName ?? "OpenCode",
      ttlMs: this.defaultTtlSeconds * 1_000,
      ...(options.now ? { now: options.now } : {}),
      ...(options.randomBytes ? { randomBytes: options.randomBytes } : {}),
    });
  }

  async request(input: SecretRequestInput): Promise<PendingSecretRequest> {
    validateRequest(input);
    this.forgetOld();
    this.assertAvailable();
    const server = this.serve((incoming) => this.intake.handle(incoming));
    const route = await this.publish(server);
    let ticket: SecretIntakeTicket;
    try {
      ticket = this.ticket(input);
    } catch (error) {
      await this.discard(server, route);
      throw error;
    }
    const record: ActiveRequest = { ticket, key: input.key, server, ...(route ? { route } : {}), waiters: [] };
    record.watcher = this.watch(record);
    this.active.set(ticket.id, record);
    const base = route?.url ?? `http://127.0.0.1:${server.port}`;
    return {
      requestID: ticket.id,
      url: `${base.replace(/\/+$/, "")}${ticket.path}`,
      expiresAt: ticket.expiresAt,
      key: input.key,
      status: "pending",
    };
  }

  async status(input: { requestID: string; waitSeconds?: number }): Promise<SecretRequestState> {
    this.forgetOld();
    const known = this.settled.get(input.requestID);
    if (known) return known;
    const record = this.active.get(input.requestID);
    if (!record) return this.orphan(input.requestID);
    const current = this.intake.result(input.requestID);
    if (current && current.stage !== "pending") {
      this.settle(record, current);
      return this.settled.get(input.requestID) ?? { requestID: input.requestID, status: "pending" };
    }
    await this.wait(record, clamp(input.waitSeconds ?? DEFAULT_WAIT_SECONDS, 0, MAX_WAIT_SECONDS));
    return this.settled.get(input.requestID) ?? { requestID: input.requestID, status: "pending", key: record.key };
  }

  async close(): Promise<void> {
    for (const record of this.active.values()) this.cleanup(record);
    this.active.clear();
    this.settled.clear();
    this.settledAt.clear();
  }

  private ticket(input: SecretRequestInput): SecretIntakeTicket {
    return this.intake.request({
      workspaceId: this.workspaceId,
      key: input.key,
      label: input.label,
      ...(input.hint ? { hint: input.hint } : {}),
      ttlMs: clamp(input.ttlSeconds ?? this.defaultTtlSeconds, 60, 3_600) * 1_000,
    });
  }

  private assertAvailable(): void {
    if (this.active.size >= MAX_ACTIVE) throw new Error("Too many secret requests are already open; finish or cancel one first.");
    if (this.tunnel || this.allowLoopback) return;
    throw new Error(
      "OpenTunnel is not available, so the secret page cannot be published. " +
      "Install it (https://opentunnel.xyz) or set SECRET_INTAKE_LOOPBACK=1 for same-machine use.",
    );
  }

  private async publish(server: LoopbackServer): Promise<TunnelRoute | undefined> {
    if (!this.tunnel) return undefined;
    try {
      return await this.tunnel.add(server.port);
    } catch (error) {
      await this.discard(server, undefined);
      throw error;
    }
  }

  private async discard(server: LoopbackServer, route: TunnelRoute | undefined): Promise<void> {
    server.stop(true);
    if (route) await this.tunnel?.remove(route.name).catch(() => undefined);
  }

  private orphan(requestID: string): SecretRequestState {
    const result = this.intake.result(requestID);
    return result ? stateOf(requestID, result) : { requestID, status: "unknown" };
  }

  private forgetOld(): void {
    const time = this.now();
    for (const [id, at] of this.settledAt) {
      if (at + SETTLED_RETENTION_MS > time) continue;
      this.settledAt.delete(id);
      this.settled.delete(id);
    }
  }

  private cleanup(record: ActiveRequest): void {
    if (record.watcher) clearInterval(record.watcher);
    record.server.stop(true);
    if (record.route) void this.tunnel?.remove(record.route.name).catch(() => undefined);
  }

  private settle(record: ActiveRequest, result: SecretIntakeResult): void {
    this.active.delete(record.ticket.id);
    this.settled.set(record.ticket.id, stateOf(record.ticket.id, result));
    this.settledAt.set(record.ticket.id, this.now());
    for (const wake of record.waiters.splice(0)) wake();
    timer(() => this.cleanup(record), CLEANUP_GRACE_MS);
  }

  private watch(record: ActiveRequest): ReturnType<typeof setInterval> {
    const handle = setInterval(() => {
      const result = this.intake.result(record.ticket.id);
      if (!result || result.stage === "pending") {
        this.forgetOld();
        return;
      }
      clearInterval(handle);
      this.settle(record, result);
    }, WATCH_INTERVAL_MS);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  }

  private wait(record: ActiveRequest, seconds: number): Promise<void> {
    if (seconds <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const handle = timer(resolve, seconds * 1_000);
      record.waiters.push(() => {
        clearTimeout(handle);
        resolve();
      });
    });
  }
}

export function createSecretRequestHost(options: SecretRequestHostOptions): SecretRequestHost {
  return new SecretRequestSession(options);
}
