#!/usr/bin/env node

import { Command } from 'commander';
import chalk from 'chalk';
import { LatencyProxy, ProxyConfigError, validateProxyConfig } from './proxy';
import type { ValidatedProxyConfig } from './types';

export interface CliRawOptions {
  target: string;
  port: string;
  minLatency: string;
  maxLatency: string;
  faultRate: string;
  faultStatus: string;
  maxBodyBytes?: string;
  maxLogEntries?: string;
  upstreamTimeoutMs?: string;
  seed?: string;
}

const STRICT_INT_RE = /^-?\d+$/;
const STRICT_FLOAT_RE = /^-?(?:\d+\.?\d*|\.\d+)$/;

export function parseStrictInt(raw: string, name: string): number {
  const trimmed = raw.trim();
  if (!STRICT_INT_RE.test(trimmed)) {
    throw new ProxyConfigError(`${name} must be a valid integer (received "${raw}")`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    throw new ProxyConfigError(`${name} must be a finite safe integer (received "${raw}")`);
  }
  return value;
}

export function parseStrictFloat(raw: string, name: string): number {
  const trimmed = raw.trim();
  if (!STRICT_FLOAT_RE.test(trimmed)) {
    throw new ProxyConfigError(`${name} must be a valid finite number (received "${raw}")`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    throw new ProxyConfigError(`${name} must be a finite number (received "${raw}")`);
  }
  return value;
}

export function parseCliConfig(options: CliRawOptions): ValidatedProxyConfig {
  return validateProxyConfig({
    targetRpcUrl: options.target,
    port: parseStrictInt(options.port, 'port'),
    minLatencyMs: parseStrictFloat(options.minLatency, 'minLatencyMs'),
    maxLatencyMs: parseStrictFloat(options.maxLatency, 'maxLatencyMs'),
    faultRate: parseStrictFloat(options.faultRate, 'faultRate'),
    faultStatusCode: parseStrictInt(options.faultStatus, 'faultStatusCode'),
    ...(options.maxBodyBytes !== undefined
      ? { maxBodyBytes: parseStrictInt(options.maxBodyBytes, 'maxBodyBytes') }
      : {}),
    ...(options.maxLogEntries !== undefined
      ? { maxLogEntries: parseStrictInt(options.maxLogEntries, 'maxLogEntries') }
      : {}),
    ...(options.upstreamTimeoutMs !== undefined
      ? { upstreamTimeoutMs: parseStrictInt(options.upstreamTimeoutMs, 'upstreamTimeoutMs') }
      : {}),
    ...(options.seed !== undefined
      ? { seed: parseStrictInt(options.seed, 'seed') }
      : {}),
  });
}

export function createProgram(): Command {
  const program = new Command();

  program
    .name('simulated-network-latency')
    .description(
      'Mock Stellar RPC proxy that injects configurable network latency and fault conditions',
    )
    .version('0.0.1')
    .requiredOption('--target <url>', 'Upstream Soroban RPC URL to forward requests to')
    .option('--port <number>', 'Local port to listen on', '8899')
    .option('--min-latency <ms>', 'Minimum injected latency in ms', '0')
    .option('--max-latency <ms>', 'Maximum injected latency in ms', '0')
    .option('--fault-rate <rate>', 'Fraction of requests (0-1) to fail outright', '0')
    .option('--fault-status <code>', 'HTTP status code for faulted requests', '503')
    .option('--max-body-bytes <bytes>', 'Maximum request body size in bytes')
    .option('--max-log-entries <count>', 'Maximum number of diagnostic log entries retained')
    .option('--upstream-timeout-ms <ms>', 'Upstream request timeout in ms')
    .option('--seed <integer>', 'Optional integer seed for reproducible latency/fault sequences')
    .action(async (options: CliRawOptions) => {
      let config: ValidatedProxyConfig;
      try {
        config = parseCliConfig(options);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(chalk.red(`Invalid configuration: ${message}`));
        process.exit(1);
      }

      const proxy = new LatencyProxy(config);
      await proxy.start();
      const listeningPort = proxy.getPort() ?? config.port;
      console.log(
        chalk.green(
          `✓ Proxying to ${config.targetRpcUrl} on http://localhost:${listeningPort}`,
        ),
      );
      console.log(
        chalk.gray(
          `  latency: ${config.minLatencyMs}-${config.maxLatencyMs}ms, fault rate: ${config.faultRate * 100}%${config.seed !== undefined ? `, seed: ${config.seed}` : ''}`,
        ),
      );

      process.on('SIGINT', async () => {
        await proxy.stop();
        process.exit(0);
      });
    });

  return program;
}

if (require.main === module) {
  createProgram().parse();
}
