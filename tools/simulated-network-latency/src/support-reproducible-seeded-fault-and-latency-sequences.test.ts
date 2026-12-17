import * as http from 'http';
import type { AddressInfo } from 'net';
import fetch from 'node-fetch';
import { afterEach, describe, expect, it } from 'vitest';
import { createSeededRandom, LatencyProxy, pickLatencyMs, shouldFault } from './proxy';
import type { ProxyConfig } from './types';

const activeServers: Array<{ stop: () => Promise<void> }> = [];

async function startUpstreamServer(): Promise<{ url: string; stop: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    let id: string | number | null = null;
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: string | number | null;
      };
      if (parsed.id !== undefined) id = parsed.id;
    } catch {
      id = null;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: 'ok' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const handle = {
    url: `http://127.0.0.1:${port}`,
    stop: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
  activeServers.push(handle);
  return handle;
}

async function startProxy(
  config: ProxyConfig,
): Promise<{ proxy: LatencyProxy; url: string }> {
  const proxy = new LatencyProxy(config);
  await proxy.start();
  const port = proxy.getPort();
  if (port === null) throw new Error('Proxy failed to bind port');
  activeServers.push({ stop: () => proxy.stop() });
  return { proxy, url: `http://127.0.0.1:${port}` };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.stop();
  }
});

describe('LatencyProxy reproducible seeded fault and latency sequences (#1763)', () => {
  it('produces identical latency and fault sequences for the same seed and changes for different seeds', async () => {
    const upstream = await startUpstreamServer();
    const base: ProxyConfig = {
      targetRpcUrl: upstream.url,
      port: 0,
      minLatencyMs: 1,
      maxLatencyMs: 8,
      faultRate: 0.5,
      faultStatusCode: 503,
      seed: 1337,
    };

    const runA = await startProxy({ ...base, seed: 1337 });
    const runB = await startProxy({ ...base, seed: 1337 });
    const runC = await startProxy({ ...base, seed: 9001 });

    const sendSequence = async (url: string, count: number): Promise<number[]> => {
      const statuses: number[] = [];
      for (let i = 1; i <= count; i++) {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: i,
            method: 'sendTransaction',
            params: { secretToken: 'super-secret-do-not-log' },
          }),
        });
        statuses.push(res.status);
      }
      return statuses;
    };

    const statusesA = await sendSequence(runA.url, 12);
    const statusesB = await sendSequence(runB.url, 12);
    const statusesC = await sendSequence(runC.url, 12);

    expect(statusesA).toEqual(statusesB);
    expect(runA.proxy.log.map((e) => ({ seq: e.sequence, seed: e.seed, latencyMs: e.latencyMs, faulted: e.faulted }))).toEqual(
      runB.proxy.log.map((e) => ({ seq: e.sequence, seed: e.seed, latencyMs: e.latencyMs, faulted: e.faulted })),
    );

    // Different seed changes the sequence
    const latA = runA.proxy.log.map((e) => e.latencyMs);
    const latC = runC.proxy.log.map((e) => e.latencyMs);
    expect(latA).not.toEqual(latC);
    expect(statusesC.length).toBe(12);

    // Bounded diagnostics record seed and sequence without leaking payload secrets
    expect(JSON.stringify(runA.proxy.log)).not.toContain('super-secret-do-not-log');
    expect(runA.proxy.log[0].sequence).toBe(1);
    expect(runA.proxy.log[0].seed).toBe(1337);
  });

  it('enforces bounded diagnostic log retention and supports injected random source', async () => {
    const upstream = await startUpstreamServer();
    const samples = [0.0, 0.2, 1.0, 0.8, 0.5, 0.1];
    let idx = 0;
    const { proxy, url } = await startProxy({
      targetRpcUrl: upstream.url,
      port: 0,
      minLatencyMs: 0,
      maxLatencyMs: 10,
      faultRate: 0.5,
      faultStatusCode: 503,
      maxLogEntries: 2,
      random: () => samples[idx++ % samples.length],
    });

    for (let i = 1; i <= 3; i++) {
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: i, method: 'getHealth' }),
      });
    }

    expect(proxy.log).toHaveLength(2);
    expect(proxy.log.map((e) => e.sequence)).toEqual([2, 3]);
    expect(proxy.log[0].faulted).toBe(false);
    expect(proxy.log[1].faulted).toBe(true);
  });

  it('defines deterministic arrival ordering under concurrent requests and exact 0/1 fault boundaries', async () => {
    const upstream = await startUpstreamServer();

    // Inject descending latencies so request 1 sleeps longer than request 2,
    // verifying sequence and RNG draw assignment happen synchronously on arrival.
    const draws = [
      0.9, // req 1 latency = 9ms
      0.1, // req 1 faulted = true (< 0.5)
      0.1, // req 2 latency = 1ms
      0.9, // req 2 faulted = false (>= 0.5)
    ];
    let cursor = 0;
    const { proxy, url } = await startProxy({
      targetRpcUrl: upstream.url,
      port: 0,
      minLatencyMs: 0,
      maxLatencyMs: 10,
      faultRate: 0.5,
      faultStatusCode: 503,
      random: () => draws[cursor++ % draws.length],
    });

    const [r1, r2] = await Promise.all([
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'c1', method: 'first' }),
      }),
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'c2', method: 'second' }),
      }),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([200, 503]);
    const bySeq = [...proxy.log].sort((a, b) => a.sequence - b.sequence);
    expect(bySeq.map((e) => e.sequence)).toEqual([1, 2]);
    expect(bySeq[0].latencyMs).toBeCloseTo(9, 5);
    expect(bySeq[0].faulted).toBe(true);
    expect(bySeq[1].latencyMs).toBeCloseTo(1, 5);
    expect(bySeq[1].faulted).toBe(false);

    // Exact boundary behavior for faultRate 0 and 1 regardless of RNG output
    const base: ProxyConfig = {
      targetRpcUrl: upstream.url,
      port: 0,
      minLatencyMs: 5,
      maxLatencyMs: 15,
      faultRate: 0,
      faultStatusCode: 503,
    };
    const rng = createSeededRandom(42);
    expect(pickLatencyMs(base, rng)).toBeGreaterThanOrEqual(5);
    expect(shouldFault({ ...base, faultRate: 0 }, () => 0)).toBe(false);
    expect(shouldFault({ ...base, faultRate: 1 }, () => 0.9999999)).toBe(true);
    expect(shouldFault({ ...base, faultRate: 1 }, () => 1)).toBe(true);
  });
});
