import { beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_INTERVAL_SEC,
  MAX_PORT,
  MIN_INTERVAL_SEC,
  MIN_PORT,
  validateCliOptions,
} from './index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgRoot = path.resolve(__dirname, '..');
const distEntry = path.join(pkgRoot, 'dist', 'index.js');

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate ephemeral port')));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve(port);
        }
      });
    });
  });
}

function isPortListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function runCliSync(args: string[]) {
  return spawnSync(process.execPath, [distEntry, ...args], {
    cwd: pkgRoot,
    encoding: 'utf8',
    timeout: 10_000,
  });
}

describe('rpc-health-daemon CLI argument and endpoint URL validation', () => {
  beforeAll(() => {
    const tscPath = path.join(pkgRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    const build = spawnSync(process.execPath, [tscPath, '-p', path.join(pkgRoot, 'tsconfig.json')], {
      cwd: pkgRoot,
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (build.status !== 0) {
      throw new Error(`Failed to compile rpc-health-daemon: ${build.stderr || build.stdout}`);
    }
  });

  it('rejects numeric arguments with trailing suffixes', () => {
    const intervalRes = runCliSync(['--interval-sec', '5junk', '--port', '9090']);
    expect(intervalRes.status).toBe(1);
    expect(intervalRes.stderr).toContain('--interval-sec');

    const portRes = runCliSync(['--interval-sec', '5', '--port', '9090abc']);
    expect(portRes.status).toBe(1);
    expect(portRes.stderr).toContain('--port');
  });

  it('rejects fractional numeric arguments', () => {
    const intervalRes = runCliSync(['--interval-sec', '1.5', '--port', '9090']);
    expect(intervalRes.status).toBe(1);
    expect(intervalRes.stderr).toContain('--interval-sec');

    const portRes = runCliSync(['--interval-sec', '5', '--port', '8080.5']);
    expect(portRes.status).toBe(1);
    expect(portRes.stderr).toContain('--port');
  });

  it('rejects out-of-range and overflowing interval and port values', () => {
    const overflowInterval = runCliSync([
      '--interval-sec',
      String(MAX_INTERVAL_SEC + 1),
      '--port',
      '9090',
    ]);
    expect(overflowInterval.status).toBe(1);
    expect(overflowInterval.stderr).toContain('--interval-sec');

    const hugeInterval = runCliSync([
      '--interval-sec',
      '9999999999999999999999',
      '--port',
      '9090',
    ]);
    expect(hugeInterval.status).toBe(1);

    const zeroInterval = runCliSync(['--interval-sec', '0', '--port', '9090']);
    expect(zeroInterval.status).toBe(1);

    const negativeInterval = runCliSync(['--interval-sec', '-5', '--port', '9090']);
    expect(negativeInterval.status).toBe(1);

    const zeroPort = runCliSync(['--interval-sec', '5', '--port', '0']);
    expect(zeroPort.status).toBe(1);
    expect(zeroPort.stderr).toContain('--port');

    const highPort = runCliSync(['--interval-sec', '5', '--port', String(MAX_PORT + 1)]);
    expect(highPort.status).toBe(1);
    expect(highPort.stderr).toContain('--port');
  });

  it('rejects unsupported URL schemes and malformed URLs without leaking credentials', () => {
    const ftpRes = runCliSync([
      '--rpc-url',
      'ftp://secretuser:secretpass@rpc.example.com/path',
      '--interval-sec',
      '5',
      '--port',
      '9090',
    ]);
    expect(ftpRes.status).toBe(1);
    expect(ftpRes.stderr).toContain('--rpc-url');
    expect(ftpRes.stderr).not.toContain('secretuser');
    expect(ftpRes.stderr).not.toContain('secretpass');

    const fileRes = runCliSync(['--rpc-url', 'file:///etc/passwd']);
    expect(fileRes.status).toBe(1);
    expect(fileRes.stderr).toContain('--rpc-url');

    const wsRes = runCliSync(['--rpc-url', 'ws://localhost:8000']);
    expect(wsRes.status).toBe(1);
    expect(wsRes.stderr).toContain('--rpc-url');

    const malformedRes = runCliSync(['--rpc-url', 'not-a-valid-url']);
    expect(malformedRes.status).toBe(1);
    expect(malformedRes.stderr).toContain('--rpc-url');
  });

  it('opens no listening socket when configuration is invalid', async () => {
    const port = await getFreePort();

    const invalidUrlRes = runCliSync([
      '--rpc-url',
      'ftp://invalid.example.com',
      '--interval-sec',
      '5',
      '--port',
      String(port),
    ]);
    expect(invalidUrlRes.status).toBe(1);
    expect(await isPortListening(port)).toBe(false);

    const invalidIntervalRes = runCliSync([
      '--rpc-url',
      'https://soroban-testnet.stellar.org',
      '--interval-sec',
      '5junk',
      '--port',
      String(port),
    ]);
    expect(invalidIntervalRes.status).toBe(1);
    expect(await isPortListening(port)).toBe(false);
  });

  it('accepts valid boundary values and redacts URL credentials from output', async () => {
    const minConfig = validateCliOptions({
      rpcUrl: 'http://user:pass@localhost:8000/rpc',
      intervalSec: String(MIN_INTERVAL_SEC),
      port: String(MIN_PORT),
    });
    expect(minConfig.intervalSec).toBe(MIN_INTERVAL_SEC);
    expect(minConfig.port).toBe(MIN_PORT);
    expect(minConfig.redactedRpcUrl).toBe('http://localhost:8000/rpc');
    expect(minConfig.redactedRpcUrl).not.toContain('user');
    expect(minConfig.redactedRpcUrl).not.toContain('pass');

    const maxConfig = validateCliOptions({
      rpcUrl: 'https://soroban-testnet.stellar.org',
      intervalSec: String(MAX_INTERVAL_SEC),
      port: String(MAX_PORT),
    });
    expect(maxConfig.intervalSec).toBe(MAX_INTERVAL_SEC);
    expect(maxConfig.port).toBe(MAX_PORT);

    // Subprocess smoke test at valid upper interval boundary with credentials in URL
    const port = await getFreePort();
    const child = spawn(
      process.execPath,
      [
        distEntry,
        '--rpc-url',
        'http://alice:topsecret@127.0.0.1:1/rpc',
        '--interval-sec',
        String(MAX_INTERVAL_SEC),
        '--port',
        String(port),
      ],
      { cwd: pkgRoot, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error(`Timed out waiting for startup log. stdout=${stdout} stderr=${stderr}`));
        }, 5_000);

        const checkReady = () => {
          if (stdout.includes(`Metrics server listening on port ${port}`)) {
            clearTimeout(timeout);
            resolve();
          }
        };

        child.stdout.on('data', checkReady);
        child.once('exit', (code) => {
          clearTimeout(timeout);
          reject(new Error(`CLI exited unexpectedly with code ${code}: ${stderr}`));
        });
      });

      expect(stdout).toContain('http://127.0.0.1:1/rpc');
      expect(stdout).not.toContain('alice');
      expect(stdout).not.toContain('topsecret');
      expect(stderr).not.toContain('alice');
      expect(stderr).not.toContain('topsecret');
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        setTimeout(resolve, 1_000);
      });
    }
  });
});
