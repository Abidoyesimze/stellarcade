import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Alerter, MetricsServer } from './alerter.js';
import { HealthChecker, type HealthReport } from './health-checker.js';

interface HttpResponseResult {
  statusCode: number;
  body: string;
}

function httpGet(port: number, path: string): Promise<HttpResponseResult> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { hostname: '127.0.0.1', port, path, agent: false },
      (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => {
          body += chunk.toString();
        });
        res.on('end', () => {
          resolve({ statusCode: res.statusCode ?? 0, body });
        });
      },
    );
    req.on('error', reject);
  });
}

function makeReport(overrides: Partial<HealthReport> = {}): HealthReport {
  return {
    timestamp: new Date().toISOString(),
    healthy: true,
    degraded: false,
    ledgerSequence: 12345,
    latencyMs: 42,
    latencySpike: false,
    stalled: false,
    error: null,
    ...overrides,
  };
}

describe('RPC health metrics unknown and stale reporting (#1759)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  it('reports unknown readiness before the first report while keeping liveness ok', async () => {
    let nowMs = 1_000_000;
    const alerter = new Alerter({ maxStaleAgeMs: 10_000, now: () => nowMs });
    const server = new MetricsServer(alerter, 0);
    await server.start();
    cleanups.push(() => server.stop());

    const port = server.getPort();

    // Process liveness is separate and succeeds
    const live = await httpGet(port, '/livez');
    expect(live.statusCode).toBe(200);
    expect(JSON.parse(live.body)).toEqual({ status: 'ok', live: true });

    // RPC readiness is not healthy before the first poll
    for (const endpoint of ['/readyz', '/health']) {
      const res = await httpGet(port, endpoint);
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body)).toEqual({
        status: 'unknown',
        ready: false,
        state: 'unknown',
        lastCheckAgeMs: null,
        maxStaleAgeMs: 10_000,
      });
    }

    const metrics = await httpGet(port, '/metrics');
    expect(metrics.statusCode).toBe(200);
    expect(metrics.body).toContain('soroban_rpc_health_status 0');
    expect(metrics.body).toContain('soroban_rpc_health_state{state="unknown"} 1');
    expect(metrics.body).toContain('soroban_rpc_health_state{state="healthy"} 0');
    expect(metrics.body).toContain('soroban_rpc_health_state{state="unhealthy"} 0');
    expect(metrics.body).toContain('soroban_rpc_health_state{state="stale"} 0');
    expect(metrics.body).toContain('soroban_rpc_last_check_age_seconds -1');

    nowMs += 5_000;
    expect(alerter.getReadinessStatus().state).toBe('unknown');
  });

  it('produces consistent HTTP and Prometheus output across success, failure, recovery, and staleness', async () => {
    let nowMs = 2_000_000;
    const alerter = new Alerter({ maxStaleAgeMs: 5_000, now: () => nowMs });
    const server = new MetricsServer(alerter, 0);
    await server.start();
    cleanups.push(() => server.stop());

    const port = server.getPort();

    // 1. Fresh success
    alerter.updateMetrics(makeReport({ healthy: true, ledgerSequence: 100, latencyMs: 25 }));
    nowMs += 1_500;

    const readyOk = await httpGet(port, '/readyz');
    expect(readyOk.statusCode).toBe(200);
    expect(JSON.parse(readyOk.body)).toEqual({
      status: 'ok',
      ready: true,
      state: 'healthy',
      lastCheckAgeMs: 1_500,
      maxStaleAgeMs: 5_000,
    });

    const healthOk = await httpGet(port, '/health');
    expect(healthOk.statusCode).toBe(200);
    expect(JSON.parse(healthOk.body).state).toBe('healthy');

    const metricsOk = await httpGet(port, '/metrics');
    expect(metricsOk.body).toContain('soroban_rpc_health_status 1');
    expect(metricsOk.body).toContain('soroban_rpc_health_state{state="healthy"} 1');
    expect(metricsOk.body).toContain('soroban_rpc_last_check_age_seconds 1.5');

    // 2. Fresh failure
    alerter.updateMetrics(
      makeReport({ healthy: false, ledgerSequence: null, latencyMs: 0, error: 'RPC down' }),
    );
    nowMs += 500;

    const readyFail = await httpGet(port, '/readyz');
    expect(readyFail.statusCode).toBe(503);
    expect(JSON.parse(readyFail.body)).toEqual({
      status: 'unhealthy',
      ready: false,
      state: 'unhealthy',
      lastCheckAgeMs: 500,
      maxStaleAgeMs: 5_000,
      error: 'RPC down',
    });

    const metricsFail = await httpGet(port, '/metrics');
    expect(metricsFail.body).toContain('soroban_rpc_health_status 0');
    expect(metricsFail.body).toContain('soroban_rpc_health_state{state="unhealthy"} 1');
    expect(metricsFail.body).toContain('soroban_rpc_last_check_age_seconds 0.5');

    // 3. Recovery
    alerter.updateMetrics(makeReport({ healthy: true, ledgerSequence: 101, latencyMs: 18 }));
    nowMs += 200;

    const readyRecovered = await httpGet(port, '/readyz');
    expect(readyRecovered.statusCode).toBe(200);
    expect(JSON.parse(readyRecovered.body).state).toBe('healthy');

    const metricsRecovered = await httpGet(port, '/metrics');
    expect(metricsRecovered.body).toContain('soroban_rpc_health_status 1');
    expect(metricsRecovered.body).toContain('soroban_rpc_health_state{state="healthy"} 1');

    // 4. Stale after exceeding maxStaleAgeMs (5_000ms)
    nowMs += 6_000;

    const liveWhileStale = await httpGet(port, '/livez');
    expect(liveWhileStale.statusCode).toBe(200);

    const readyStale = await httpGet(port, '/readyz');
    expect(readyStale.statusCode).toBe(503);
    expect(JSON.parse(readyStale.body)).toEqual({
      status: 'stale',
      ready: false,
      state: 'stale',
      lastCheckAgeMs: 6_200,
      maxStaleAgeMs: 5_000,
    });

    const healthStale = await httpGet(port, '/health');
    expect(healthStale.statusCode).toBe(503);
    expect(JSON.parse(healthStale.body).state).toBe('stale');

    const metricsStale = await httpGet(port, '/metrics');
    expect(metricsStale.body).toContain('soroban_rpc_health_status 0');
    expect(metricsStale.body).toContain('soroban_rpc_health_state{state="stale"} 1');
    expect(metricsStale.body).toContain('soroban_rpc_health_state{state="healthy"} 0');
    expect(metricsStale.body).toContain('soroban_rpc_last_check_age_seconds 6.2');
  });

  it('transitions from unknown to healthy to unhealthy to recovered using a live HealthChecker', async () => {
    let rpcHealthy = true;
    let sequence = 500;

    const rpcServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => {
        raw += chunk.toString();
      });
      req.on('end', () => {
        const body = JSON.parse(raw) as { id: number; method: string };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (body.method === 'getHealth') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { status: rpcHealthy ? 'OK' : 'UNHEALTHY' },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { sequence: ++sequence },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => rpcServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () => new Promise<void>((resolve) => rpcServer.close(() => resolve())),
    );
    const rpcPort = (rpcServer.address() as AddressInfo).port;

    let nowMs = 3_000_000;
    const alerter = new Alerter({ maxStaleAgeMs: 4_000, now: () => nowMs });
    const metricsServer = new MetricsServer(alerter, 0);
    await metricsServer.start();
    cleanups.push(() => metricsServer.stop());

    const checker = new HealthChecker(`http://127.0.0.1:${rpcPort}`, 60, alerter);
    const metricsPort = metricsServer.getPort();

    // Unknown before first runCheck
    expect((await httpGet(metricsPort, '/readyz')).statusCode).toBe(503);

    // Healthy check
    await checker.runCheck();
    expect((await httpGet(metricsPort, '/readyz')).statusCode).toBe(200);
    expect((await httpGet(metricsPort, '/metrics')).body).toContain('soroban_rpc_health_status 1');

    // Unhealthy check
    rpcHealthy = false;
    await checker.runCheck();
    const unhealthyRes = await httpGet(metricsPort, '/readyz');
    expect(unhealthyRes.statusCode).toBe(503);
    expect(JSON.parse(unhealthyRes.body).state).toBe('unhealthy');

    // Recovery check
    rpcHealthy = true;
    await checker.runCheck();
    expect((await httpGet(metricsPort, '/readyz')).statusCode).toBe(200);

    // Staleness after polling stops
    nowMs += 5_000;
    const staleRes = await httpGet(metricsPort, '/readyz');
    expect(staleRes.statusCode).toBe(503);
    expect(JSON.parse(staleRes.body).state).toBe('stale');
  });
});
