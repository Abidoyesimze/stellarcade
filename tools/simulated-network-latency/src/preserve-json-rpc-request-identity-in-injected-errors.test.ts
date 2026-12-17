import * as http from 'http';
import type { AddressInfo } from 'net';
import fetch from 'node-fetch';
import { afterEach, describe, expect, it } from 'vitest';
import { LatencyProxy } from './proxy';

const activeServers: Array<{ stop: () => Promise<void> }> = [];

async function startUpstreamServer(
  handler: (body: string, res: http.ServerResponse) => void,
): Promise<{ url: string; stop: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    handler(Buffer.concat(chunks).toString('utf8'), res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const handle = {
    url: `http://127.0.0.1:${port}`,
    stop: () =>
      new Promise<void>((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
  activeServers.push(handle);
  return handle;
}

async function startProxy(
  config: ConstructorParameters<typeof LatencyProxy>[0],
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

describe('LatencyProxy JSON-RPC request identity preservation (#1762)', () => {
  it('preserves string, numeric, and null IDs on injected fault error envelopes', async () => {
    const { url } = await startProxy({
      targetRpcUrl: 'http://127.0.0.1:1',
      port: 0,
      minLatencyMs: 0,
      maxLatencyMs: 0,
      faultRate: 1,
      faultStatusCode: 503,
    });

    for (const id of ['req-abc-1', 42, 0, null] as const) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'getHealth' }),
      });
      expect(res.status).toBe(503);
      const body = (await res.json()) as {
        jsonrpc: string;
        id: string | number | null;
        error: { code: number; message: string };
      };
      expect(body.jsonrpc).toBe('2.0');
      expect(body.id).toBe(id);
      expect(body.error.code).toBe(-32000);
    }
  });

  it('preserves request ID on upstream unreachable proxy errors', async () => {
    // Use an ephemeral closed port so fetch fails with ECONNREFUSED
    const closed = await startUpstreamServer((_b, res) => {
      res.writeHead(200);
      res.end('{}');
    });
    await closed.stop();

    const { url } = await startProxy({
      targetRpcUrl: closed.url,
      port: 0,
      minLatencyMs: 0,
      maxLatencyMs: 0,
      faultRate: 0,
      faultStatusCode: 503,
    });

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'upstream-err-7', method: 'getLatestLedger' }),
    });

    expect(res.status).toBe(502);
    const body = (await res.json()) as {
      jsonrpc: string;
      id: string | number | null;
      error: { code: number; message: string };
    };
    expect(body.jsonrpc).toBe('2.0');
    expect(body.id).toBe('upstream-err-7');
    expect(body.error.code).toBe(-32001);
  });

  it('returns no JSON-RPC response body for notifications and notification-only batches', async () => {
    const { url } = await startProxy({
      targetRpcUrl: 'http://127.0.0.1:1',
      port: 0,
      minLatencyMs: 0,
      maxLatencyMs: 0,
      faultRate: 1,
      faultStatusCode: 503,
    });

    const singleNotif = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifyEvent' }),
    });
    expect(singleNotif.status).toBe(503);
    expect(await singleNotif.text()).toBe('');

    const batchNotif = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', method: 'notifyOne' },
        { jsonrpc: '2.0', method: 'notifyTwo' },
      ]),
    });
    expect(batchNotif.status).toBe(503);
    expect(await batchNotif.text()).toBe('');
  });

  it('correlates non-notification IDs in mixed batches and omits notification entries', async () => {
    const { url } = await startProxy({
      targetRpcUrl: 'http://127.0.0.1:1',
      port: 0,
      minLatencyMs: 0,
      maxLatencyMs: 0,
      faultRate: 1,
      faultStatusCode: 500,
    });

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 'batch-1', method: 'getHealth' },
        { jsonrpc: '2.0', method: 'notifyOnly' },
        { jsonrpc: '2.0', id: 99, method: 'getLedger' },
      ]),
    });

    expect(res.status).toBe(500);
    const items = (await res.json()) as Array<{
      jsonrpc: string;
      id: string | number | null;
      error: { code: number; message: string };
    }>;
    expect(items).toHaveLength(2);
    expect(items[0].id).toBe('batch-1');
    expect(items[1].id).toBe(99);
    expect(items.every((item) => item.jsonrpc === '2.0' && item.error.code === -32000)).toBe(true);
  });

  it('handles malformed JSON without crashing and keeps transparent upstream responses and body bounds', async () => {
    const upstream = await startUpstreamServer((body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 'ok-1', result: { echoedLength: body.length } }));
    });

    const faultedProxy = await startProxy({
      targetRpcUrl: upstream.url,
      port: 0,
      minLatencyMs: 0,
      maxLatencyMs: 0,
      faultRate: 1,
      faultStatusCode: 503,
      maxBodyBytes: 64,
    });

    // Malformed JSON under fault returns id: null envelope and does not crash
    const malformedRes = await fetch(faultedProxy.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-valid-json',
    });
    expect(malformedRes.status).toBe(503);
    const malformedBody = (await malformedRes.json()) as {
      jsonrpc: string;
      id: null;
      error: { code: number };
    };
    expect(malformedBody.jsonrpc).toBe('2.0');
    expect(malformedBody.id).toBeNull();

    // Oversized body is rejected with HTTP 413
    const oversizedRes = await fetch(faultedProxy.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'x'.repeat(128),
    });
    expect(oversizedRes.status).toBe(413);
    const oversizedBody = (await oversizedRes.json()) as { id: null; error: { code: number } };
    expect(oversizedBody.id).toBeNull();
    expect(oversizedBody.error.code).toBe(-32600);

    // Transparent upstream response when not faulted
    const passthroughProxy = await startProxy({
      targetRpcUrl: upstream.url,
      port: 0,
      minLatencyMs: 0,
      maxLatencyMs: 0,
      faultRate: 0,
      faultStatusCode: 503,
    });
    const okRes = await fetch(passthroughProxy.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'ok-1', method: 'getHealth' }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { id: string; result: { echoedLength: number } };
    expect(okBody.id).toBe('ok-1');
    expect(okBody.result.echoedLength).toBeGreaterThan(0);
  });
});
