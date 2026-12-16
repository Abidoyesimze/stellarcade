#!/usr/bin/env node

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { HealthChecker } from './health-checker.js';
import { Alerter, MetricsServer } from './alerter.js';

export interface DaemonOptions {
  rpcUrl: string;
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

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;

export async function runDaemon(options: DaemonOptions): Promise<DaemonHandle> {
  const {
    rpcUrl,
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
    console.log(`[rpc-health-daemon] Monitoring ${rpcUrl}`);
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

const isMainModule =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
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
    .action(async (opts) => {
      const rpcUrl: string = opts.rpcUrl;
      const intervalSec: number = parseInt(opts.intervalSec, 10);
      const port: number = parseInt(opts.port, 10);
      const staleAfterSec: number | undefined =
        opts.staleAfterSec !== undefined ? parseInt(opts.staleAfterSec, 10) : undefined;
      const shutdownTimeoutMs: number = parseInt(opts.shutdownTimeoutMs, 10);

      if (isNaN(intervalSec) || intervalSec <= 0) {
        console.error('Error: --interval-sec must be a positive integer');
        process.exit(1);
      }
      if (isNaN(port) || port < 0 || port > 65535) {
        console.error('Error: --port must be an integer between 0 and 65535');
        process.exit(1);
      }
      if (staleAfterSec !== undefined && (isNaN(staleAfterSec) || staleAfterSec <= 0)) {
        console.error('Error: --stale-after-sec must be a positive integer');
        process.exit(1);
      }
      if (isNaN(shutdownTimeoutMs) || shutdownTimeoutMs <= 0) {
        console.error('Error: --shutdown-timeout-ms must be a positive integer');
        process.exit(1);
      }

      try {
        await runDaemon({
          rpcUrl,
          intervalSec,
          port,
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
    });

  program.parse();
}
