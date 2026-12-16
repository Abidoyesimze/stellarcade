#!/usr/bin/env node

import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Command } from 'commander';
import { HealthChecker } from './health-checker.js';
import { Alerter, MetricsServer } from './alerter.js';

export const MIN_INTERVAL_SEC = 1;
// Maximum whole seconds whose millisecond value fits in Node's 32-bit signed timer limit (2^31 - 1 ms).
export const MAX_INTERVAL_SEC = 2_147_483;
export const MIN_PORT = 1;
export const MAX_PORT = 65_535;

const COMPLETE_UNSIGNED_INT_RE = /^[0-9]+$/;

export interface ValidatedCliConfig {
  rpcUrl: string;
  redactedRpcUrl: string;
  intervalSec: number;
  port: number;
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

export function createProgram(): Command {
  const program = new Command();

  program
    .name('rpc-health-daemon')
    .description('Soroban RPC node health monitoring daemon with Prometheus metrics')
    .version('0.0.1')
    .option('--rpc-url <url>', 'Soroban RPC URL to monitor', 'https://soroban-testnet.stellar.org')
    .option('--interval-sec <n>', 'Health check interval in seconds', '5')
    .option('--port <metrics-port>', 'Prometheus metrics HTTP server port', '9090')
    .action(async (opts: { rpcUrl: string; intervalSec: string; port: string }) => {
      let config: ValidatedCliConfig;
      try {
        config = validateCliOptions(opts);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`Error: ${message}`);
        process.exit(1);
      }

      const alerter = new Alerter();
      const metricsServer = new MetricsServer(alerter, config.port);
      const healthChecker = new HealthChecker(config.rpcUrl, config.intervalSec, alerter);

      metricsServer.start();
      console.log(`[rpc-health-daemon] Monitoring ${config.redactedRpcUrl}`);
      console.log(`[rpc-health-daemon] Health check interval: ${config.intervalSec}s`);
      console.log(`[rpc-health-daemon] Metrics server listening on port ${config.port}`);

      healthChecker.start();
    });

  return program;
}

function isMainModule(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  const currentFile = path.resolve(fileURLToPath(import.meta.url));
  const invokedFile = path.resolve(process.argv[1]);
  return currentFile === invokedFile;
}

if (isMainModule()) {
  createProgram().parse();
}
