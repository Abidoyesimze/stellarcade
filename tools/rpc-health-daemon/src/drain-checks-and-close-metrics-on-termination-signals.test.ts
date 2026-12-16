import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runDaemon } from './index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const packageRoot = path.resolve(__dirname, '..');
const distEntry = path.join(packageRoot, 'dist', 'index.js');

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/livez', agent: false }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('error', () => resolve(false));
  });
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number,
  pollMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe('RPC health CLI graceful shutdown on termination signals (#1760)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  beforeAll(() => {
    const require = createRequire(import.meta.url);
    const tscPath = require.resolve('typescript/bin/tsc');
    execFileSync(process.execPath, [tscPath, '-p', path.join(packageRoot, 'tsconfig.json')], {
      cwd: packageRoot,
      stdio: 'pipe',
    });
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  it('drains active check, closes metrics listener, and exits within deadline on subprocess SIGTERM', async () => {
    let getHealthCount = 0;
    let firstRequestArrived = false;
    let releaseFirstRequest: (() => void) | null = null;

    const rpcServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => {
        raw += chunk.toString();
      });
      req.on('end', () => {
        const body = JSON.parse(raw) as { id: number; method: string };
        if (body.method === 'getHealth') {
          getHealthCount++;
          if (getHealthCount === 1) {
            firstRequestArrived = true;
            const respond = () => {
              if (!res.writableEnded) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { status: 'OK' } }));
              }
            };
            releaseFirstRequest = respond;
            setTimeout(respond, 150);
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { status: 'OK' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { sequence: 100 } }));
      });
    });

    await new Promise<void>((resolve) => rpcServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          if (releaseFirstRequest) {
            releaseFirstRequest();
          }
          rpcServer.close(() => resolve());
        }),
    );

    const rpcPort = (rpcServer.address() as AddressInfo).port;
    const metricsPort = await getFreePort();

    const child = spawn(
      process.execPath,
      [
        distEntry,
        '--rpc-url',
        `http://127.0.0.1:${rpcPort}`,
        '--port',
        String(metricsPort),
        '--interval-sec',
        '1',
        '--shutdown-timeout-ms',
        '2000',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
      },
    );

    cleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exitPromise;
      }
    });

    await waitForCondition(() => canConnect(metricsPort), 5_000);
    await waitForCondition(() => firstRequestArrived, 5_000);

    const signalSentAt = Date.now();
    child.kill('SIGTERM');

    const result = await Promise.race([
      exitPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Subprocess did not exit within deadline')), 3_000),
      ),
    ]);
    const elapsedMs = Date.now() - signalSentAt;

    expect(elapsedMs).toBeLessThan(2_500);
    if (process.platform !== 'win32') {
      expect(result.code).toBe(0);
    }

    // Metrics listener must be closed after termination
    expect(await canConnect(metricsPort)).toBe(false);

    // Wait briefly to confirm no additional check was scheduled after shutdown
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(getHealthCount).toBe(1);
  });

  it('handles repeated termination signals idempotently without scheduling further checks', async () => {
    let getHealthCount = 0;
    const rpcServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => {
        raw += chunk.toString();
      });
      req.on('end', () => {
        const body = JSON.parse(raw) as { id: number; method: string };
        if (body.method === 'getHealth') {
          getHealthCount++;
        }
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: body.method === 'getHealth' ? { status: 'OK' } : { sequence: 1 },
              }),
            );
          }
        }, 80);
      });
    });

    await new Promise<void>((resolve) => rpcServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => rpcServer.close(() => resolve())));
    const rpcPort = (rpcServer.address() as AddressInfo).port;

    const sigtermBefore = process.listenerCount('SIGTERM');
    const sigintBefore = process.listenerCount('SIGINT');
    let shutdownCallbackCount = 0;

    const handle = await runDaemon({
      rpcUrl: `http://127.0.0.1:${rpcPort}`,
      intervalSec: 1,
      port: 0,
      shutdownTimeoutMs: 1_500,
      registerSignals: true,
      onShutdownComplete: () => {
        shutdownCallbackCount++;
      },
    });

    const metricsPort = handle.metricsServer.getPort();
    expect(await canConnect(metricsPort)).toBe(true);

    // Emit repeated signals and concurrent shutdown calls
    const p1 = handle.shutdown('SIGTERM');
    const p2 = handle.shutdown('SIGINT');
    const p3 = handle.shutdown('SIGTERM');
    expect(p1).toBe(p2);
    expect(p2).toBe(p3);
    await Promise.all([p1, p2, p3]);

    expect(shutdownCallbackCount).toBe(1);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
    expect(await canConnect(metricsPort)).toBe(false);

    const countAtShutdown = getHealthCount;
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(getHealthCount).toBe(countAtShutdown);
  });

  it('handles metrics-port startup failure cleanly without unhandled errors or active timers', async () => {
    let rpcRequests = 0;
    const rpcServer = http.createServer((_req, res) => {
      rpcRequests++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { status: 'OK' } }));
    });
    await new Promise<void>((resolve) => rpcServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => rpcServer.close(() => resolve())));
    const rpcPort = (rpcServer.address() as AddressInfo).port;

    // Occupy a port to force EADDRINUSE
    const blocker = http.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
    const occupiedPort = (blocker.address() as AddressInfo).port;

    const sigtermBefore = process.listenerCount('SIGTERM');
    const sigintBefore = process.listenerCount('SIGINT');

    await expect(
      runDaemon({
        rpcUrl: `http://127.0.0.1:${rpcPort}`,
        intervalSec: 1,
        port: occupiedPort,
        shutdownTimeoutMs: 1_000,
        registerSignals: true,
      }),
    ).rejects.toThrow();

    // Signal listeners must be removed and no health check timer started
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);

    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(rpcRequests).toBe(0);
  });
});
