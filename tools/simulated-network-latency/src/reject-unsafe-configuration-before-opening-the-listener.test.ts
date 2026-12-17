import { describe, expect, it } from 'vitest';
import { parseCliConfig } from './index';
import {
  LatencyProxy,
  MAX_ALLOWED_BODY_BYTES,
  MAX_ALLOWED_LATENCY_MS,
  MAX_ALLOWED_LOG_ENTRIES,
  MAX_ALLOWED_TIMEOUT_MS,
  ProxyConfigError,
  validateProxyConfig,
} from './proxy';
import type { ProxyConfig } from './types';

const validConfig: ProxyConfig = {
  targetRpcUrl: 'https://soroban-testnet.stellar.org',
  port: 0,
  minLatencyMs: 10,
  maxLatencyMs: 50,
  faultRate: 0.25,
  faultStatusCode: 503,
  maxBodyBytes: 1024,
  maxLogEntries: 100,
  upstreamTimeoutMs: 5000,
};

describe('LatencyProxy unsafe configuration rejection (#1761)', () => {
  it('accepts a valid configuration and applies safe defaults', () => {
    const validated = validateProxyConfig({
      targetRpcUrl: 'http://127.0.0.1:8000',
      port: 0,
      minLatencyMs: 0,
      maxLatencyMs: 0,
      faultRate: 0,
      faultStatusCode: 503,
    });
    expect(validated.maxBodyBytes).toBeGreaterThan(0);
    expect(validated.maxLogEntries).toBeGreaterThan(0);
    expect(validated.upstreamTimeoutMs).toBeGreaterThan(0);
  });

  it('rejects NaN, Infinity, and -Infinity in direct library construction before listening', () => {
    const invalidConfigs: ProxyConfig[] = [
      { ...validConfig, port: Number.NaN },
      { ...validConfig, port: Number.POSITIVE_INFINITY },
      { ...validConfig, minLatencyMs: Number.NaN },
      { ...validConfig, maxLatencyMs: Number.POSITIVE_INFINITY },
      { ...validConfig, faultRate: Number.NaN },
      { ...validConfig, faultRate: Number.NEGATIVE_INFINITY },
      { ...validConfig, faultStatusCode: Number.NaN },
      { ...validConfig, maxBodyBytes: Number.NaN },
      { ...validConfig, maxLogEntries: Number.POSITIVE_INFINITY },
      { ...validConfig, upstreamTimeoutMs: Number.NaN },
      { ...validConfig, seed: Number.NaN },
    ];

    for (const cfg of invalidConfigs) {
      expect(() => new LatencyProxy(cfg)).toThrow(ProxyConfigError);
    }
  });

  it('rejects negative retention/body/timeout limits and out-of-range bounds', () => {
    const invalidConfigs: ProxyConfig[] = [
      { ...validConfig, maxLogEntries: -1 },
      { ...validConfig, maxLogEntries: MAX_ALLOWED_LOG_ENTRIES + 1 },
      { ...validConfig, maxBodyBytes: 0 },
      { ...validConfig, maxBodyBytes: -100 },
      { ...validConfig, maxBodyBytes: MAX_ALLOWED_BODY_BYTES + 1 },
      { ...validConfig, upstreamTimeoutMs: 0 },
      { ...validConfig, upstreamTimeoutMs: -50 },
      { ...validConfig, upstreamTimeoutMs: MAX_ALLOWED_TIMEOUT_MS + 1 },
      { ...validConfig, port: -1 },
      { ...validConfig, port: 65536 },
      { ...validConfig, port: 8080.5 },
    ];

    for (const cfg of invalidConfigs) {
      expect(() => new LatencyProxy(cfg)).toThrow(ProxyConfigError);
    }
  });

  it('rejects reversed latency, negative latency, out-of-range faultRate, and unsupported HTTP statuses', () => {
    const invalidConfigs: ProxyConfig[] = [
      { ...validConfig, minLatencyMs: -1, maxLatencyMs: 10 },
      { ...validConfig, minLatencyMs: 100, maxLatencyMs: 50 },
      { ...validConfig, maxLatencyMs: MAX_ALLOWED_LATENCY_MS + 1 },
      { ...validConfig, faultRate: -0.01 },
      { ...validConfig, faultRate: 1.01 },
      { ...validConfig, faultStatusCode: 200 },
      { ...validConfig, faultStatusCode: 399 },
      { ...validConfig, faultStatusCode: 600 },
      { ...validConfig, faultStatusCode: 503.5 },
    ];

    for (const cfg of invalidConfigs) {
      expect(() => new LatencyProxy(cfg)).toThrow(ProxyConfigError);
    }
  });

  it('rejects non-HTTP(S) target URLs before listening', () => {
    const badUrls = [
      '',
      'not-a-url',
      'file:///etc/passwd',
      'ftp://example.org/rpc',
      'javascript:alert(1)',
      'ws://localhost:8000',
    ];

    for (const targetRpcUrl of badUrls) {
      expect(() => new LatencyProxy({ ...validConfig, targetRpcUrl })).toThrow(ProxyConfigError);
    }
  });

  it('rejects malformed numeric CLI strings instead of silently truncating', () => {
    const baseCli = {
      target: 'https://soroban-testnet.stellar.org',
      port: '8899',
      minLatency: '0',
      maxLatency: '10',
      faultRate: '0.1',
      faultStatus: '503',
    };

    expect(() => parseCliConfig({ ...baseCli, port: '8899abc' })).toThrow(ProxyConfigError);
    expect(() => parseCliConfig({ ...baseCli, minLatency: '10ms' })).toThrow(ProxyConfigError);
    expect(() => parseCliConfig({ ...baseCli, maxLatency: 'NaN' })).toThrow(ProxyConfigError);
    expect(() => parseCliConfig({ ...baseCli, faultRate: '0.5xyz' })).toThrow(ProxyConfigError);
    expect(() => parseCliConfig({ ...baseCli, faultStatus: '503!' })).toThrow(ProxyConfigError);
    expect(() => parseCliConfig({ ...baseCli, maxLogEntries: '-5' })).toThrow(ProxyConfigError);
    expect(() => parseCliConfig({ ...baseCli, maxBodyBytes: 'Infinity' })).toThrow(ProxyConfigError);
    expect(() => parseCliConfig({ ...baseCli, minLatency: '50', maxLatency: '10' })).toThrow(
      ProxyConfigError,
    );
  });
});
