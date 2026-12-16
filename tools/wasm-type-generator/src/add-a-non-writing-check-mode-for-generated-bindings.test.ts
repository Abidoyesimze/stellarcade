import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, runGenerator, sha256Hex } from './index';

function encodeU32(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(value >>> 0, 0);
  return buf;
}

function encodeXdrString(str: string): Buffer {
  const strBuf = Buffer.from(str, 'utf8');
  const padding = (4 - (strBuf.length % 4)) % 4;
  return Buffer.concat([encodeU32(strBuf.length), strBuf, Buffer.alloc(padding)]);
}

function encodeVarUint32(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function buildCustomSection(name: string, payload: Buffer): Buffer {
  const nameBuf = Buffer.from(name, 'utf8');
  const content = Buffer.concat([encodeVarUint32(nameBuf.length), nameBuf, payload]);
  return Buffer.concat([Buffer.from([0x00]), encodeVarUint32(content.length), content]);
}

function createValidContractWasm(functionName = 'play_round'): Buffer {
  const magicAndVersion = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  // FunctionV0 (kind = 0): doc, name, inputs (1: amount u64), outputs (1: bool)
  const fnEntry = Buffer.concat([
    encodeU32(0), // kind = FunctionV0
    encodeXdrString('Starts a round'),
    encodeXdrString(functionName),
    encodeU32(1), // 1 input
    encodeXdrString('Bet amount'),
    encodeXdrString('amount'),
    encodeU32(6), // SC_SPEC_TYPE_U64
    encodeU32(1), // 1 output
    encodeU32(1), // SC_SPEC_TYPE_BOOL
  ]);

  const envMetaSection = buildCustomSection('contractenvmetav0', encodeU32(21));
  const specSection = buildCustomSection('contractspecv0', fnEntry);
  return Buffer.concat([magicAndVersion, envMetaSection, specSection]);
}

function createInvalidWasmWithoutSpec(): Buffer {
  return Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-type-gen-check-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('wasm-type-generator non-writing check mode (#1764)', () => {
  it('passes with unchanged bytes and mtime when committed bindings match', () => {
    const dir = makeTempDir();
    const wasmPath = path.join(dir, 'contract.wasm');
    const outPath = path.join(dir, 'bindings.ts');
    const wasmBytes = createValidContractWasm();
    fs.writeFileSync(wasmPath, wasmBytes);

    const genResult = runGenerator({ wasm: wasmPath, out: outPath });
    expect(genResult.ok).toBe(true);

    const fixedTime = new Date('2025-01-01T00:00:00.000Z');
    fs.utimesSync(outPath, fixedTime, fixedTime);
    const beforeBytes = fs.readFileSync(outPath);
    const beforeStat = fs.statSync(outPath);

    const stdout: string[] = [];
    const stderr: string[] = [];
    const cliRun = runCli(['node', 'wasm-type-generator', '--wasm', wasmPath, '--out', outPath, '--check'], {
      stdout: (m) => stdout.push(m),
      stderr: (m) => stderr.push(m),
    });

    expect(cliRun.exitCode).toBe(0);
    expect(stderr).toHaveLength(0);
    expect(stdout.join('\n')).toContain(outPath);
    expect(stdout.join('\n')).toContain(sha256Hex(wasmBytes));

    const afterBytes = fs.readFileSync(outPath);
    const afterStat = fs.statSync(outPath);
    expect(afterBytes.equals(beforeBytes)).toBe(true);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it('fails nonzero on stale output without writing or mutating the file', () => {
    const dir = makeTempDir();
    const wasmPath = path.join(dir, 'contract.wasm');
    const outPath = path.join(dir, 'bindings.ts');
    const wasmBytes = createValidContractWasm('play_round');
    fs.writeFileSync(wasmPath, wasmBytes);

    const staleContent = '// stale bindings\nexport interface SorobanContractClient {}\n';
    fs.writeFileSync(outPath, staleContent, 'utf8');
    const fixedTime = new Date('2025-02-02T00:00:00.000Z');
    fs.utimesSync(outPath, fixedTime, fixedTime);
    const beforeStat = fs.statSync(outPath);

    const stdout: string[] = [];
    const stderr: string[] = [];
    const cliRun = runCli(['node', 'wasm-type-generator', '-w', wasmPath, '-o', outPath, '--check'], {
      stdout: (m) => stdout.push(m),
      stderr: (m) => stderr.push(m),
    });

    expect(cliRun.exitCode).toBe(1);
    expect(cliRun.result?.errorCode).toBe('OUTPUT_DRIFT');
    expect(stderr.join('\n')).toContain(outPath);
    expect(stderr.join('\n')).toContain(sha256Hex(wasmBytes));
    expect(stderr.join('\n')).toContain(sha256Hex(Buffer.from(staleContent, 'utf8')));

    // File remains untouched on disk
    expect(fs.readFileSync(outPath, 'utf8')).toBe(staleContent);
    expect(fs.statSync(outPath).mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it('fails with distinct OUTPUT_MISSING error when output does not exist and does not create files or directories', () => {
    const dir = makeTempDir();
    const wasmPath = path.join(dir, 'contract.wasm');
    const nestedDir = path.join(dir, 'generated', 'nested');
    const outPath = path.join(nestedDir, 'bindings.ts');
    const wasmBytes = createValidContractWasm();
    fs.writeFileSync(wasmPath, wasmBytes);

    const result = runGenerator({ wasm: wasmPath, out: outPath, check: true });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('OUTPUT_MISSING');
    expect(result.message).toContain(outPath);
    expect(result.message).toContain(sha256Hex(wasmBytes));
    expect(fs.existsSync(outPath)).toBe(false);
    expect(fs.existsSync(nestedDir)).toBe(false);
  });

  it('distinguishes parse failures from missing output errors', () => {
    const dir = makeTempDir();
    const badWasmPath = path.join(dir, 'invalid.wasm');
    const outPath = path.join(dir, 'missing-output.ts');
    const badWasmBytes = createInvalidWasmWithoutSpec();
    fs.writeFileSync(badWasmPath, badWasmBytes);

    const checkResult = runGenerator({ wasm: badWasmPath, out: outPath, check: true });
    expect(checkResult.ok).toBe(false);
    expect(checkResult.errorCode).toBe('PARSE_ERROR');
    expect(checkResult.message).toContain(sha256Hex(badWasmBytes));
    expect(fs.existsSync(outPath)).toBe(false);
  });

  it('produces identical output across repeated generation runs from the same fixture', () => {
    const dir = makeTempDir();
    const wasmPath = path.join(dir, 'contract.wasm');
    const outPathA = path.join(dir, 'a.ts');
    const outPathB = path.join(dir, 'b.ts');
    fs.writeFileSync(wasmPath, createValidContractWasm('deterministic_fn'));

    const resA = runGenerator({ wasm: wasmPath, out: outPathA });
    const resB = runGenerator({ wasm: wasmPath, out: outPathB });

    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
    expect(resA.expectedDigest).toBe(resB.expectedDigest);
    expect(fs.readFileSync(outPathA, 'utf8')).toBe(fs.readFileSync(outPathB, 'utf8'));
  });
});
