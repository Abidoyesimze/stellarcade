import * as http from 'http';
import type { AddressInfo } from 'net';
import fetch, { type RequestInit } from 'node-fetch';
import type {
  JsonRpcId,
  ProxyConfig,
  RandomSource,
  RequestLogEntry,
  ValidatedProxyConfig,
} from './types';

export const DEFAULT_MAX_BODY_BYTES = 1_048_576; // 1 MiB
export const MAX_ALLOWED_BODY_BYTES = 100 * 1_048_576; // 100 MiB
export const DEFAULT_MAX_LOG_ENTRIES = 1_000;
export const MAX_ALLOWED_LOG_ENTRIES = 100_000;
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000;
export const MAX_ALLOWED_TIMEOUT_MS = 300_000;
export const MAX_ALLOWED_LATENCY_MS = 300_000;
export const MIN_FAULT_STATUS_CODE = 400;
export const MAX_FAULT_STATUS_CODE = 599;

export class ProxyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProxyConfigError';
  }
}

function assertFiniteNumber(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ProxyConfigError(`${name} must be a finite number`);
  }
  return value;
}

function assertFiniteInteger(value: unknown, name: string): number {
  const num = assertFiniteNumber(value, name);
  if (!Number.isInteger(num)) {
    throw new ProxyConfigError(`${name} must be an integer`);
  }
  return num;
}

/**
 * Validates all proxy configuration inputs with finite, safe bounds before
 * opening any network listener.
 */
export function validateProxyConfig(config: ProxyConfig): ValidatedProxyConfig {
  if (!config || typeof config !== 'object') {
    throw new ProxyConfigError('Proxy configuration must be an object');
  }

  if (typeof config.targetRpcUrl !== 'string' || config.targetRpcUrl.trim().length === 0) {
    throw new ProxyConfigError('targetRpcUrl must be a non-empty HTTP(S) URL');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(config.targetRpcUrl);
  } catch {
    throw new ProxyConfigError(`targetRpcUrl is not a valid URL: ${config.targetRpcUrl}`);
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new ProxyConfigError(
      `targetRpcUrl must use http: or https: protocol (received ${parsedUrl.protocol})`,
    );
  }

  if (!parsedUrl.hostname) {
    throw new ProxyConfigError('targetRpcUrl must include a hostname');
  }

  const port = assertFiniteInteger(config.port, 'port');
  if (port < 0 || port > 65535) {
    throw new ProxyConfigError('port must be an integer between 0 and 65535');
  }

  const minLatencyMs = assertFiniteNumber(config.minLatencyMs, 'minLatencyMs');
  if (minLatencyMs < 0 || minLatencyMs > MAX_ALLOWED_LATENCY_MS) {
    throw new ProxyConfigError(
      `minLatencyMs must be between 0 and ${MAX_ALLOWED_LATENCY_MS}`,
    );
  }

  const maxLatencyMs = assertFiniteNumber(config.maxLatencyMs, 'maxLatencyMs');
  if (maxLatencyMs < 0 || maxLatencyMs > MAX_ALLOWED_LATENCY_MS) {
    throw new ProxyConfigError(
      `maxLatencyMs must be between 0 and ${MAX_ALLOWED_LATENCY_MS}`,
    );
  }

  if (maxLatencyMs < minLatencyMs) {
    throw new ProxyConfigError(
      `maxLatencyMs (${maxLatencyMs}) must be greater than or equal to minLatencyMs (${minLatencyMs})`,
    );
  }

  const faultRate = assertFiniteNumber(config.faultRate, 'faultRate');
  if (faultRate < 0 || faultRate > 1) {
    throw new ProxyConfigError('faultRate must be between 0 and 1 (inclusive)');
  }

  const faultStatusCode = assertFiniteInteger(config.faultStatusCode, 'faultStatusCode');
  if (faultStatusCode < MIN_FAULT_STATUS_CODE || faultStatusCode > MAX_FAULT_STATUS_CODE) {
    throw new ProxyConfigError(
      `faultStatusCode must be an HTTP error status between ${MIN_FAULT_STATUS_CODE} and ${MAX_FAULT_STATUS_CODE}`,
    );
  }

  const maxBodyBytes =
    config.maxBodyBytes === undefined
      ? DEFAULT_MAX_BODY_BYTES
      : assertFiniteInteger(config.maxBodyBytes, 'maxBodyBytes');
  if (maxBodyBytes < 1 || maxBodyBytes > MAX_ALLOWED_BODY_BYTES) {
    throw new ProxyConfigError(
      `maxBodyBytes must be an integer between 1 and ${MAX_ALLOWED_BODY_BYTES}`,
    );
  }

  const maxLogEntries =
    config.maxLogEntries === undefined
      ? DEFAULT_MAX_LOG_ENTRIES
      : assertFiniteInteger(config.maxLogEntries, 'maxLogEntries');
  if (maxLogEntries < 0 || maxLogEntries > MAX_ALLOWED_LOG_ENTRIES) {
    throw new ProxyConfigError(
      `maxLogEntries must be an integer between 0 and ${MAX_ALLOWED_LOG_ENTRIES}`,
    );
  }

  const upstreamTimeoutMs =
    config.upstreamTimeoutMs === undefined
      ? DEFAULT_UPSTREAM_TIMEOUT_MS
      : assertFiniteInteger(config.upstreamTimeoutMs, 'upstreamTimeoutMs');
  if (upstreamTimeoutMs < 1 || upstreamTimeoutMs > MAX_ALLOWED_TIMEOUT_MS) {
    throw new ProxyConfigError(
      `upstreamTimeoutMs must be an integer between 1 and ${MAX_ALLOWED_TIMEOUT_MS}`,
    );
  }

  if (config.seed !== undefined) {
    assertFiniteInteger(config.seed, 'seed');
  }

  if (config.random !== undefined && typeof config.random !== 'function') {
    throw new ProxyConfigError('random must be a function returning a number in [0, 1)');
  }

  return {
    ...config,
    port,
    minLatencyMs,
    maxLatencyMs,
    faultRate,
    faultStatusCode,
    maxBodyBytes,
    maxLogEntries,
    upstreamTimeoutMs,
  };
}

/**
 * Creates a deterministic Mulberry32 PRNG for reproducible simulation testing.
 * Returns numbers uniformly in [0, 1). Not intended for cryptographic or game randomness.
 */
export function createSeededRandom(seed: number): RandomSource {
  assertFiniteInteger(seed, 'seed');
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Picks a latency value uniformly between config.minLatencyMs and
 * config.maxLatencyMs (inclusive) using the provided random source.
 */
export function pickLatencyMs(
  config: ProxyConfig,
  rng: RandomSource = Math.random,
): number {
  const { minLatencyMs, maxLatencyMs } = config;
  const sample = rng();
  if (maxLatencyMs <= minLatencyMs) return minLatencyMs;
  return minLatencyMs + sample * (maxLatencyMs - minLatencyMs);
}

/**
 * Returns true if this request should be faulted, per config.faultRate.
 * Boundary rates 0 and 1 always return false and true respectively.
 */
export function shouldFault(
  config: ProxyConfig,
  rng: RandomSource = Math.random,
): boolean {
  const sample = rng();
  if (config.faultRate <= 0) return false;
  if (config.faultRate >= 1) return true;
  return sample < config.faultRate;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type ParsedJsonRpcRequest =
  | { kind: 'single'; method: string; id: JsonRpcId }
  | { kind: 'notification'; method: string }
  | {
      kind: 'batch';
      method: string;
      items: Array<{ isNotification: boolean; id: JsonRpcId }>;
    }
  | { kind: 'malformed'; method: 'unknown' };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeJsonRpcId(id: unknown): JsonRpcId {
  if (typeof id === 'string') return id;
  if (typeof id === 'number' && Number.isFinite(id)) return id;
  return null;
}

/**
 * Parses a JSON-RPC 2.0 request body to classify single requests, notifications,
 * batches, and malformed payloads without crashing on invalid JSON.
 *
 * Contract for synthetic error responses:
 * - Single request with `id` (string, finite number, or null): returns a JSON-RPC
 *   error envelope preserving `id`.
 * - Single notification (object without `id` property): returns no response body
 *   (empty body with the synthetic HTTP status code), per JSON-RPC 2.0 §4.1.
 * - Non-empty batch array: returns an array of error envelopes for non-notification
 *   entries only; if all entries are notifications, returns no response body (never `[]`),
 *   per JSON-RPC 2.0 §6.
 * - Empty batch (`[]`) or malformed/non-object JSON: returns a single error envelope
 *   with `id: null`.
 */
export function parseJsonRpcBody(body: string): ParsedJsonRpcRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { kind: 'malformed', method: 'unknown' };
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return { kind: 'malformed', method: 'unknown' };
    }
    const items = parsed.map((entry) => {
      if (!isPlainObject(entry)) {
        return { isNotification: false, id: null as JsonRpcId };
      }
      if (!Object.prototype.hasOwnProperty.call(entry, 'id') || entry.id === undefined) {
        return { isNotification: true, id: null as JsonRpcId };
      }
      return { isNotification: false, id: normalizeJsonRpcId(entry.id) };
    });
    return { kind: 'batch', method: 'batch', items };
  }

  if (isPlainObject(parsed)) {
    const method =
      typeof parsed.method === 'string' && parsed.method.length > 0
        ? parsed.method
        : 'unknown';
    if (!Object.prototype.hasOwnProperty.call(parsed, 'id') || parsed.id === undefined) {
      return { kind: 'notification', method };
    }
    return { kind: 'single', method, id: normalizeJsonRpcId(parsed.id) };
  }

  return { kind: 'malformed', method: 'unknown' };
}

export function buildSyntheticErrorPayload(
  parsed: ParsedJsonRpcRequest,
  code: number,
  message: string,
): string | null {
  switch (parsed.kind) {
    case 'single':
      return JSON.stringify({
        jsonrpc: '2.0',
        id: parsed.id,
        error: { code, message },
      });
    case 'notification':
      return null;
    case 'batch': {
      const responses = parsed.items
        .filter((item) => !item.isNotification)
        .map((item) => ({
          jsonrpc: '2.0',
          id: item.id,
          error: { code, message },
        }));
      if (responses.length === 0) return null;
      return JSON.stringify(responses);
    }
    case 'malformed':
      return JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code, message },
      });
  }
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeds maximum allowed size');
    this.name = 'PayloadTooLargeError';
  }
}

export class LatencyProxy {
  private server: http.Server | null = null;
  private readonly activeControllers: Set<AbortController> = new Set();
  private readonly config: ValidatedProxyConfig;
  private readonly rng: RandomSource;
  private requestSequence = 0;
  public readonly log: RequestLogEntry[] = [];

  /**
   * Deterministic simulation ordering contract:
   * Each incoming HTTP request is assigned a monotonically increasing 1-based
   * `sequence` number synchronously upon arrival (before any async body read
   * or latency sleep) and immediately draws its two random samples in fixed
   * order: (1) latency sample, (2) fault decision sample. This guarantees
   * identical fault/latency sequences for identical seeds and arrival order,
   * even under concurrent requests with varying latencies.
   */
  constructor(config: ProxyConfig) {
    this.config = validateProxyConfig(config);
    if (this.config.random) {
      this.rng = this.config.random;
    } else if (this.config.seed !== undefined) {
      this.rng = createSeededRandom(this.config.seed);
    } else {
      this.rng = Math.random;
    }
  }

  getConfig(): Readonly<ValidatedProxyConfig> {
    return this.config;
  }

  getPort(): number | null {
    if (!this.server) return null;
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') return null;
    return (addr as AddressInfo).port;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      server.once('error', reject);
      server.listen(this.config.port, () => {
        server.off('error', reject);
        this.server = server;
        resolve();
      });
    });
  }

  stop(): Promise<void> {
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
    return new Promise((resolve, reject) => {
      if (!this.server) return resolve();
      const srv = this.server;
      this.server = null;
      srv.close((err) => (err ? reject(err) : resolve()));
      srv.closeAllConnections?.();
    });
  }

  private recordLog(entry: RequestLogEntry): void {
    if (this.config.maxLogEntries === 0) {
      return;
    }
    this.log.push(entry);
    if (this.log.length > this.config.maxLogEntries) {
      this.log.splice(0, this.log.length - this.config.maxLogEntries);
    }
  }

  private async readBodyBounded(req: http.IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > this.config.maxBodyBytes) {
        req.resume();
        throw new PayloadTooLargeError();
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString('utf-8');
  }

  private sendSyntheticError(
    res: http.ServerResponse,
    statusCode: number,
    parsed: ParsedJsonRpcRequest,
    code: number,
    message: string,
  ): void {
    const payload = buildSyntheticErrorPayload(parsed, code, message);
    if (payload === null) {
      res.writeHead(statusCode);
      res.end();
      return;
    }
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(payload);
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Synchronously reserve sequence and draw deterministic simulation decisions
    // in arrival order before any await.
    const sequence = ++this.requestSequence;
    const latencyMs = pickLatencyMs(this.config, this.rng);
    const faulted = shouldFault(this.config, this.rng);

    let body: string;
    try {
      body = await this.readBodyBounded(req);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        this.recordLog({
          sequence,
          ...(this.config.seed !== undefined ? { seed: this.config.seed } : {}),
          method: 'unknown',
          latencyMs: 0,
          faulted: true,
          timestamp: new Date().toISOString(),
        });
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: err.message },
          }),
        );
        return;
      }
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Failed to read request body' },
        }),
      );
      return;
    }

    const parsed = parseJsonRpcBody(body);

    if (latencyMs > 0) {
      await sleep(latencyMs);
    }

    this.recordLog({
      sequence,
      ...(this.config.seed !== undefined ? { seed: this.config.seed } : {}),
      method: parsed.method,
      latencyMs,
      faulted,
      timestamp: new Date().toISOString(),
    });

    if (faulted) {
      this.sendSyntheticError(
        res,
        this.config.faultStatusCode,
        parsed,
        -32000,
        'Simulated network fault',
      );
      return;
    }

    const controller = new AbortController();
    this.activeControllers.add(controller);
    const timeoutId = setTimeout(() => controller.abort(), this.config.upstreamTimeoutMs);

    try {
      const upstream = await fetch(this.config.targetRpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: controller.signal as unknown as RequestInit['signal'],
      });
      const text = await upstream.text();
      const contentType = upstream.headers.get('content-type') ?? 'application/json';
      if (!res.writableEnded) {
        res.writeHead(upstream.status, { 'Content-Type': contentType });
        res.end(text);
      }
    } catch (err) {
      if (!res.writableEnded) {
        const isTimeout = err instanceof Error && err.name === 'AbortError';
        if (isTimeout) {
          this.sendSyntheticError(res, 504, parsed, -32002, 'Upstream request timed out');
        } else {
          this.sendSyntheticError(
            res,
            502,
            parsed,
            -32001,
            `Upstream unreachable: ${(err as Error).message}`,
          );
        }
      }
    } finally {
      clearTimeout(timeoutId);
      this.activeControllers.delete(controller);
    }
  }
}
