import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { HealthReport } from './health-checker.js';

export type RpcHealthState = 'unknown' | 'healthy' | 'unhealthy' | 'stale';

export interface AlerterOptions {
  /** Maximum age in milliseconds before the latest RPC report is considered stale. */
  maxStaleAgeMs?: number;
  /** Clock function returning current epoch time in milliseconds. */
  now?: () => number;
}

export interface RpcReadinessStatus {
  state: RpcHealthState;
  ready: boolean;
  lastCheckAgeMs: number | null;
  maxStaleAgeMs: number;
  lastError: string | null;
}

const DEFAULT_MAX_STALE_AGE_MS = 30_000;

export class Alerter {
  private lastReportHealthy: boolean | null = null;
  private lastReportAtMs: number | null = null;
  private lastError: string | null = null;
  private ledgerSequence: number = 0;
  private latencyMs: number = 0;
  private stalledTotal: number = 0;
  private latencySpikeTotal: number = 0;
  private readonly maxStaleAgeMs: number;
  private readonly now: () => number;

  constructor(options: AlerterOptions = {}) {
    const maxStale = options.maxStaleAgeMs ?? DEFAULT_MAX_STALE_AGE_MS;
    if (!Number.isFinite(maxStale) || maxStale <= 0) {
      throw new Error('maxStaleAgeMs must be a positive finite number');
    }
    this.maxStaleAgeMs = maxStale;
    this.now = options.now ?? (() => Date.now());
  }

  updateMetrics(report: HealthReport): void {
    this.lastReportHealthy = report.healthy;
    this.lastReportAtMs = this.now();
    this.lastError = report.error;
    if (report.ledgerSequence !== null) {
      this.ledgerSequence = report.ledgerSequence;
    }
    this.latencyMs = report.latencyMs;
  }

  getReadinessStatus(): RpcReadinessStatus {
    if (this.lastReportAtMs === null || this.lastReportHealthy === null) {
      return {
        state: 'unknown',
        ready: false,
        lastCheckAgeMs: null,
        maxStaleAgeMs: this.maxStaleAgeMs,
        lastError: null,
      };
    }

    const lastCheckAgeMs = Math.max(0, this.now() - this.lastReportAtMs);
    if (lastCheckAgeMs > this.maxStaleAgeMs) {
      return {
        state: 'stale',
        ready: false,
        lastCheckAgeMs,
        maxStaleAgeMs: this.maxStaleAgeMs,
        lastError: this.lastError,
      };
    }

    if (this.lastReportHealthy) {
      return {
        state: 'healthy',
        ready: true,
        lastCheckAgeMs,
        maxStaleAgeMs: this.maxStaleAgeMs,
        lastError: null,
      };
    }

    return {
      state: 'unhealthy',
      ready: false,
      lastCheckAgeMs,
      maxStaleAgeMs: this.maxStaleAgeMs,
      lastError: this.lastError,
    };
  }

  logAlerts(report: HealthReport): void {
    if (!report.healthy) {
      console.error(`[ALERT] [${report.timestamp}] RPC node unhealthy: ${report.error}`);
    }
    if (report.stalled) {
      console.error(
        `[ALERT] [${report.timestamp}] Ledger stalled at sequence ${report.ledgerSequence} for >30s`,
      );
    }
    if (report.latencySpike) {
      console.warn(
        `[WARN]  [${report.timestamp}] Latency spike: ${report.latencyMs}ms (threshold: 1000ms)`,
      );
    }
  }

  recordStall(): void {
    this.stalledTotal++;
  }

  recordLatencySpike(ms: number): void {
    this.latencySpikeTotal++;
    console.warn(`[WARN]  Latency spike recorded: ${ms}ms`);
  }

  getPrometheusMetrics(): string {
    const readiness = this.getReadinessStatus();
    const healthStatus = readiness.ready ? 1 : 0;
    const lastCheckAgeSeconds =
      readiness.lastCheckAgeMs === null ? -1 : Number((readiness.lastCheckAgeMs / 1000).toFixed(3));

    const lines = [
      `# HELP soroban_rpc_health_status Whether the RPC node has a fresh healthy report (1) or is unknown/unhealthy/stale (0)`,
      `# TYPE soroban_rpc_health_status gauge`,
      `soroban_rpc_health_status ${healthStatus}`,
      '',
      `# HELP soroban_rpc_health_state Explicit RPC readiness state (1 for active state, 0 otherwise)`,
      `# TYPE soroban_rpc_health_state gauge`,
      `soroban_rpc_health_state{state="unknown"} ${readiness.state === 'unknown' ? 1 : 0}`,
      `soroban_rpc_health_state{state="healthy"} ${readiness.state === 'healthy' ? 1 : 0}`,
      `soroban_rpc_health_state{state="unhealthy"} ${readiness.state === 'unhealthy' ? 1 : 0}`,
      `soroban_rpc_health_state{state="stale"} ${readiness.state === 'stale' ? 1 : 0}`,
      '',
      `# HELP soroban_rpc_last_check_age_seconds Age in seconds since the last completed RPC health check (-1 if never checked)`,
      `# TYPE soroban_rpc_last_check_age_seconds gauge`,
      `soroban_rpc_last_check_age_seconds ${lastCheckAgeSeconds}`,
      '',
      `# HELP soroban_rpc_ledger_sequence Current ledger sequence number`,
      `# TYPE soroban_rpc_ledger_sequence gauge`,
      `soroban_rpc_ledger_sequence ${this.ledgerSequence}`,
      '',
      `# HELP soroban_rpc_latency_ms Response latency in milliseconds`,
      `# TYPE soroban_rpc_latency_ms gauge`,
      `soroban_rpc_latency_ms ${this.latencyMs}`,
      '',
      `# HELP soroban_rpc_stalled_total Total number of stalled ledger alerts`,
      `# TYPE soroban_rpc_stalled_total counter`,
      `soroban_rpc_stalled_total ${this.stalledTotal}`,
      '',
      `# HELP soroban_rpc_latency_spike_total Total number of latency spike alerts`,
      `# TYPE soroban_rpc_latency_spike_total counter`,
      `soroban_rpc_latency_spike_total ${this.latencySpikeTotal}`,
      '',
    ];
    return lines.join('\n');
  }
}

export class MetricsServer {
  private alerter: Alerter;
  private port: number;
  private server: http.Server | null = null;
  private stopPromise: Promise<void> | null = null;

  constructor(alerter: Alerter, port: number) {
    this.alerter = alerter;
    this.port = port;
  }

  getPort(): number {
    const addr = this.server?.address();
    if (addr && typeof addr === 'object') {
      return (addr as AddressInfo).port;
    }
    return this.port;
  }

  start(): Promise<void> {
    if (this.server) {
      return Promise.resolve();
    }

    const server = http.createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0];

      if (path === '/metrics' && req.method === 'GET') {
        const metrics = this.alerter.getPrometheusMetrics();
        res.writeHead(200, {
          'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        });
        res.end(metrics);
      } else if ((path === '/livez' || path === '/live') && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', live: true }));
      } else if ((path === '/readyz' || path === '/health') && req.method === 'GET') {
        const readiness = this.alerter.getReadinessStatus();
        const statusCode = readiness.ready ? 200 : 503;
        const body: Record<string, unknown> = {
          status: readiness.ready ? 'ok' : readiness.state,
          ready: readiness.ready,
          state: readiness.state,
          lastCheckAgeMs: readiness.lastCheckAgeMs,
          maxStaleAgeMs: readiness.maxStaleAgeMs,
        };
        if (readiness.lastError !== null) {
          body.error = readiness.lastError;
        }
        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found\n');
      }
    });

    this.server = server;
    this.stopPromise = null;

    return new Promise<void>((resolve, reject) => {
      const onStartupError = (err: Error) => {
        server.removeListener('listening', onListening);
        if (this.server === server) {
          this.server = null;
        }
        reject(err);
      };

      const onListening = () => {
        server.removeListener('error', onStartupError);
        server.on('error', (err) => {
          console.error(`[metrics-server] Runtime error: ${err.message}`);
        });
        console.log(
          `[metrics-server] Prometheus metrics available at http://localhost:${this.getPort()}/metrics`,
        );
        resolve();
      };

      server.once('error', onStartupError);
      server.once('listening', onListening);
      server.listen(this.port);
    });
  }

  stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    const server = this.server;
    if (!server) {
      return Promise.resolve();
    }

    this.stopPromise = new Promise<void>((resolve) => {
      this.server = null;
      if (!server.listening) {
        resolve();
        return;
      }

      server.close(() => resolve());
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });

    return this.stopPromise;
  }
}
