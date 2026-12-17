export type RandomSource = () => number;

export type JsonRpcId = string | number | null;

export interface ProxyConfig {
  targetRpcUrl: string;
  port: number;
  minLatencyMs: number;
  maxLatencyMs: number;
  faultRate: number; // 0-1, probability a request fails outright
  faultStatusCode: number;
  /** Maximum request body size in bytes (default: 1 MiB). */
  maxBodyBytes?: number;
  /** Maximum number of diagnostic log entries retained in memory (default: 1000). */
  maxLogEntries?: number;
  /** Upstream request timeout in milliseconds (default: 30000). */
  upstreamTimeoutMs?: number;
  /** Optional finite integer seed for reproducible latency and fault sequences. */
  seed?: number;
  /** Optional injected random source returning floats in [0, 1). Overrides seed if both are set. */
  random?: RandomSource;
}

export interface ValidatedProxyConfig extends ProxyConfig {
  maxBodyBytes: number;
  maxLogEntries: number;
  upstreamTimeoutMs: number;
}

export interface RequestLogEntry {
  sequence: number;
  seed?: number;
  method: string;
  latencyMs: number;
  faulted: boolean;
  timestamp: string;
}
