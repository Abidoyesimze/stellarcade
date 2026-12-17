import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseMaxBytes, evaluateBudget } from './index';

const entry = path.join(__dirname, 'index.ts');
// Minimal valid module: magic + version + one custom section ("a").
const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x01, 0x61]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-budget-'));
const file = path.join(dir, 'm.wasm');
fs.writeFileSync(file, wasm);

function run(...args: string[]) {
  return spawnSync(process.execPath, ['-r', 'ts-node/register', entry, '--wasm', file, ...args], {
    encoding: 'utf8',
  });
}

describe('--max-bytes budget', () => {
  const size = wasm.length;

  it('passes below and at the budget (equality allowed)', () => {
    expect(run('--max-bytes', String(size + 1)).status).toBe(0);
    expect(run('--max-bytes', String(size)).status).toBe(0);
  });

  it('exits 2 above the budget in text and JSON modes', () => {
    expect(run('--max-bytes', String(size - 1)).status).toBe(2);
    const json = run('--json', '--max-bytes', String(size - 1));
    expect(json.status).toBe(2);
    expect(JSON.parse(json.stdout).budget).toEqual({
      maxBytes: size - 1,
      actualBytes: size,
      withinBudget: false,
    });
  });

  it('stays backward compatible without --max-bytes', () => {
    const r = run('--json');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).budget).toBeUndefined();
  });

  it('rejects malformed budgets without reporting analysis success', () => {
    for (const bad of ['abc', '-1', '1.5', '', '1e3']) {
      const r = run('--max-bytes', bad);
      expect(r.status).toBe(1);
      expect(r.stdout).not.toContain('PASS');
    }
    expect(() => parseMaxBytes('12x')).toThrow();
    expect(evaluateBudget(10, 10).withinBudget).toBe(true);
    expect(evaluateBudget(11, 10).withinBudget).toBe(false);
  });
});
