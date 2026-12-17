#!/usr/bin/env node

import { Command } from 'commander';
import { HealthChecker } from './health-checker.js';
import { Alerter, MetricsServer } from './alerter.js';

export const MIN_INTERVAL_SEC = 1;
// Maximum whole seconds whose millisecond value fits in Node's 32-bit signed timer limit (2^31 - 1 ms).
export const MAX_INTERVAL_SEC = 2_147_483;
export const MIN_PORT = 1;
export const MAX_PORT = 65_535;

const COMPLETE_UNSIGNED_INT_RE = /^[0-9]+$/;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;

export interface ValidatedCliConfig {
  rpcUrl: string;
  redactedRpcUrl: string;
  intervalSec: number;
  port: number;
}

export interface DaemonOptions {
  rpcUrl: string;
  redactedRpcUrl?: string;
  intervalSec: number;
  port: number;
  staleAfterSec?: number;
  shutdownTimeoutMs?: number;
  requestTimeoutMs?: number;
  registerSignals?: boolean;
  onShutdownComplete?: (code: number) => void;
}

export interface DaemonHandle {
  alerter: Alerter;
  metricsServer: MetricsServer;
  healthChecker: HealthChecker;
  shutdown: (signal?: string) => Promise<void>;
}

export function parseBoundedInteger(
  rawValue: string,
  flagName: string,
  min: number,
  max: number,
): number {
  if (typeof rawValue !== 'string' || !COMPLETE_UNSIGNED_INT_RE.test(rawValue)) {
    throw new Error(
      `Invalid ${flagName} value "${rawValue}": must be a complete integer between ${min} and ${max}`,
    );
  }

  const parsed = Number(rawValue);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(
      `Invalid ${flagName} value "${rawValue}": must be an integer between ${min} and ${max}`,
    );
  }

  return parsed;
}

export function redactUrlCredentials(url: URL): string {
  const sanitized = new URL(url.toString());
  sanitized.username = '';
  sanitized.password = '';
  return sanitized.toString();
}

export function validateRpcUrl(rawUrl: string): { rpcUrl: string; redactedRpcUrl: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(
      'Invalid --rpc-url: must be a valid HTTP or HTTPS URL (e.g. https://soroban-testnet.stellar.org)',
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid --rpc-url scheme "${parsed.protocol}": only http: and https: URLs are supported`,
    );
  }

  if (!parsed.hostname) {
    throw new Error('Invalid --rpc-url: URL must include a hostname');
  }

  return {
    rpcUrl: parsed.toString(),
    redactedRpcUrl: redactUrlCredentials(parsed),
  };
}

export function validateCliOptions(opts: {
  rpcUrl: string;
  intervalSec: string;
  port: string;
}): ValidatedCliConfig {
  const { rpcUrl, redactedRpcUrl } = validateRpcUrl(opts.rpcUrl);
  const intervalSec = parseBoundedInteger(
    opts.intervalSec,
    '--interval-sec',
    MIN_INTERVAL_SEC,
    MAX_INTERVAL_SEC,
  );
  const port = parseBoundedInteger(opts.port, '--port', MIN_PORT, MAX_PORT);

  return {
    rpcUrl,
    redactedRpcUrl,
    intervalSec,
    port,
  };
}

export async function runDaemon(options: DaemonOptions): Promise<DaemonHandle> {
  const {
    rpcUrl,
    redactedRpcUrl,
    intervalSec,
    port,
    staleAfterSec = Math.max(intervalSec * 3, 15),
    shutdownTimeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
    requestTimeoutMs,
    registerSignals = true,
    onShutdownComplete,
  } = options;

  const alerter = new Alerter({ maxStaleAgeMs: staleAfterSec * 1000 });
  const metricsServer = new MetricsServer(alerter, port);
  const healthChecker = new HealthChecker(rpcUrl, intervalSec, alerter, requestTimeoutMs);

  let shutdownPromise: Promise<void> | null = null;
  let shuttingDown = false;

  const cleanupSignalHandlers = (): void => {
    if (registerSignals) {
      process.removeListener('SIGTERM', onSigterm);
      process.removeListener('SIGINT', onSigint);
    }
  };

  const shutdown = (signal?: string): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shuttingDown = true;
    cleanupSignalHandlers();

    if (signal) {
      console.log(`[rpc-health-daemon] Received ${signal}, shutting down...`);
    }

    shutdownPromise = (async () => {
      let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
      const stopAll = Promise.allSettled([
        healthChecker.stop(shutdownTimeoutMs),
        metricsServer.stop(),
      ]).then(() => undefined);

      try {
        await Promise.race([
          stopAll,
          new Promise<void>((resolve) => {
            deadlineTimer = setTimeout(resolve, shutdownTimeoutMs);
          }),
        ]);
      } finally {
        if (deadlineTimer !== null) {
          clearTimeout(deadlineTimer);
        }
      }

      if (onShutdownComplete) {
        onShutdownComplete(0);
      }
    })();

    return shutdownPromise;
  };

  const onSigterm = (): void => {
    void shutdown('SIGTERM');
  };

  const onSigint = (): void => {
    void shutdown('SIGINT');
  };

  if (registerSignals) {
    process.on('SIGTERM', onSigterm);
    process.on('SIGINT', onSigint);
  }

  try {
    await metricsServer.start();
  } catch (err) {
    cleanupSignalHandlers();
    await Promise.allSettled([healthChecker.stop(0), metricsServer.stop()]);
    throw err;
  }

  if (!shuttingDown) {
    console.log(`[rpc-health-daemon] Monitoring ${redactedRpcUrl ?? rpcUrl}`);
    console.log(`[rpc-health-daemon] Health check interval: ${intervalSec}s`);
    console.log(`[rpc-health-daemon] Metrics server listening on port ${metricsServer.getPort()}`);
    healthChecker.start();
  }

  return {
    alerter,
    metricsServer,
    healthChecker,
    shutdown,
  };
}

export function createProgram(): Command {
  const program = new Command();

  program
    .name('rpc-health-daemon')
    .description('Soroban RPC node health monitoring daemon with Prometheus metrics')
    .version('0.0.1')
    .option('--rpc-url <url>', 'Soroban RPC URL to monitor', 'https://soroban-testnet.stellar.org')
    .option('--interval-sec <n>', 'Health check interval in seconds', '5')
    .option('--port <metrics-port>', 'Prometheus metrics HTTP server port', '9090')
    .option('--stale-after-sec <n>', 'Seconds before the latest RPC report is considered stale')
    .option(
      '--shutdown-timeout-ms <ms>',
      'Maximum milliseconds to wait for shutdown drain',
      String(DEFAULT_SHUTDOWN_TIMEOUT_MS),
    )
    .action(
      async (opts: {
        rpcUrl: string;
        intervalSec: string;
        port: string;
        staleAfterSec?: string;
        shutdownTimeoutMs: string;
      }) => {
        let config: ValidatedCliConfig;
        let staleAfterSec: number | undefined;
        let shutdownTimeoutMs: number;
        try {
          config = validateCliOptions(opts);
          staleAfterSec =
            opts.staleAfterSec !== undefined
              ? parseBoundedInteger(opts.staleAfterSec, '--stale-after-sec', 1, MAX_INTERVAL_SEC)
              : undefined;
          shutdownTimeoutMs = parseBoundedInteger(
            opts.shutdownTimeoutMs,
            '--shutdown-timeout-ms',
            1,
            2_147_483_647,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`Error: ${message}`);
          process.exit(1);
        }

        try {
          await runDaemon({
            rpcUrl: config.rpcUrl,
            redactedRpcUrl: config.redactedRpcUrl,
            intervalSec: config.intervalSec,
            port: config.port,
            staleAfterSec,
            shutdownTimeoutMs,
            registerSignals: true,
            onShutdownComplete: (code) => process.exit(code),
          });
        } catch (err) {
          console.error(
            `[rpc-health-daemon] Failed to start: ${err instanceof Error ? err.message : String(err)}`,
          );
          process.exit(1);
        }
      },
    );

  return program;
}

function isMainModule(): boolean {
  return typeof require !== 'undefined' && require.main === module;
}

if (isMainModule()) {
  createProgram().parse();
}
