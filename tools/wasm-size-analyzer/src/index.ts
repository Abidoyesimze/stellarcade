#!/usr/bin/env node

import * as fs from 'fs';
import { Command } from 'commander';
import { WasmAnalyzer } from './analyzer';
import { ReportGenerator } from './reporter';
import type { AnalyzerConfig } from './types';

export interface BudgetResult {
  maxBytes: number;
  actualBytes: number;
  withinBudget: boolean;
}

/** Strictly parse a non-negative integer byte count; throws on anything else. */
export function parseMaxBytes(raw: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid --max-bytes value: "${raw}" (expected a non-negative integer)`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n)) {
    throw new Error(`Invalid --max-bytes value: "${raw}" (out of range)`);
  }
  return n;
}

/** A module whose size equals maxBytes is within budget; only size > maxBytes fails. */
export function evaluateBudget(actualBytes: number, maxBytes: number): BudgetResult {
  return { maxBytes, actualBytes, withinBudget: actualBytes <= maxBytes };
}

const program = new Command();

program
  .name('wasm-size-analyzer')
  .description('Soroban WASM binary size analyzer with section breakdown and optimization recommendations')
  .version('0.0.1')
  .requiredOption('--wasm <path>', 'Path to WASM binary file')
  .option('--json', 'Output results as JSON', false)
  .option('--warn-threshold-kb <number>', 'Size warning threshold in KB', '64')
  .option('--max-bytes <number>', 'Enforced byte budget; exits 2 if size exceeds it (equal is allowed)')
  .action((options) => {
    const wasmPath = options.wasm;

    if (!fs.existsSync(wasmPath)) {
      console.error(`Error: File not found: ${wasmPath}`);
      process.exitCode = 1;
      return;
    }

    let maxBytes: number | undefined;
    if (options.maxBytes !== undefined) {
      try {
        maxBytes = parseMaxBytes(String(options.maxBytes));
      } catch (error) {
        console.error(`Error: ${(error as Error).message}`);
        process.exitCode = 1;
        return;
      }
    }

    const config: AnalyzerConfig = {
      wasmPath,
      jsonOutput: options.json,
      warnThresholdKb: parseInt(options.warnThresholdKb, 10),
    };

    try {
      const analyzer = new WasmAnalyzer(config);
      const result = analyzer.analyze();
      const reporter = new ReportGenerator(result, config.warnThresholdKb);

      const budget = maxBytes === undefined ? undefined : evaluateBudget(result.totalSize, maxBytes);

      if (config.jsonOutput) {
        if (budget) {
          console.log(JSON.stringify({ ...result, budget }, null, 2));
        } else {
          reporter.printJson();
        }
      } else {
        reporter.printTerminal();
        if (budget) {
          console.log(
            `Byte budget: ${budget.actualBytes} / ${budget.maxBytes} bytes - ${budget.withinBudget ? 'PASS' : 'FAIL'}`,
          );
        }
      }

      if (budget && !budget.withinBudget) {
        process.exitCode = 2;
      }
    } catch (error) {
      if (error instanceof Error) {
        console.error(`Error: ${error.message}`);
      } else {
        console.error('An unexpected error occurred');
      }
      process.exitCode = 1;
    }
  });

if (require.main === module) {
  program.parse();
}
