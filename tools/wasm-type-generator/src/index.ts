import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Command } from 'commander';
import { parseWasmContractSpec } from './wasm-parser';
import { generateTypeScriptDefinitions } from './ts-emitter';

export type GeneratorErrorCode =
  | 'WASM_NOT_FOUND'
  | 'PARSE_ERROR'
  | 'OUTPUT_MISSING'
  | 'OUTPUT_DRIFT'
  | 'IO_ERROR';

export interface GeneratorOptions {
  wasm: string;
  out: string;
  check?: boolean;
}

export interface GeneratorResult {
  ok: boolean;
  mode: 'generate' | 'check';
  wasmPath: string;
  outPath: string;
  inputDigest?: string;
  expectedDigest?: string;
  actualDigest?: string;
  errorCode?: GeneratorErrorCode;
  message: string;
}

export interface CliIo {
  stdout: (message: string) => void;
  stderr: (message: string) => void;
}

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function runGenerator(options: GeneratorOptions): GeneratorResult {
  const mode: 'generate' | 'check' = options.check ? 'check' : 'generate';
  const wasmPath = path.resolve(options.wasm);
  const outPath = path.resolve(options.out);

  if (!fs.existsSync(wasmPath)) {
    return {
      ok: false,
      mode,
      wasmPath,
      outPath,
      errorCode: 'WASM_NOT_FOUND',
      message: `Error: WASM file not found at path: ${wasmPath}`,
    };
  }

  let wasmBuffer: Buffer;
  try {
    wasmBuffer = fs.readFileSync(wasmPath);
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      mode,
      wasmPath,
      outPath,
      errorCode: 'IO_ERROR',
      message: `Error reading WASM file ${wasmPath}: ${errMsg}`,
    };
  }

  const inputDigest = sha256Hex(wasmBuffer);

  let expectedContent: string;
  try {
    const specResult = parseWasmContractSpec(wasmBuffer);
    expectedContent = generateTypeScriptDefinitions(specResult);
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      mode,
      wasmPath,
      outPath,
      inputDigest,
      errorCode: 'PARSE_ERROR',
      message: `Error parsing WASM contract spec (input sha256:${inputDigest}): ${errMsg}`,
    };
  }

  const expectedDigest = sha256Hex(Buffer.from(expectedContent, 'utf8'));

  if (mode === 'check') {
    if (!fs.existsSync(outPath)) {
      return {
        ok: false,
        mode,
        wasmPath,
        outPath,
        inputDigest,
        expectedDigest,
        errorCode: 'OUTPUT_MISSING',
        message: `Check failed [OUTPUT_MISSING]: output file does not exist at ${outPath} (input sha256:${inputDigest}, expected sha256:${expectedDigest})`,
      };
    }

    let actualBuffer: Buffer;
    try {
      actualBuffer = fs.readFileSync(outPath);
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        mode,
        wasmPath,
        outPath,
        inputDigest,
        expectedDigest,
        errorCode: 'IO_ERROR',
        message: `Error reading output file ${outPath} (input sha256:${inputDigest}): ${errMsg}`,
      };
    }

    const actualContent = actualBuffer.toString('utf8');
    const actualDigest = sha256Hex(actualBuffer);

    if (actualContent !== expectedContent) {
      return {
        ok: false,
        mode,
        wasmPath,
        outPath,
        inputDigest,
        expectedDigest,
        actualDigest,
        errorCode: 'OUTPUT_DRIFT',
        message: `Check failed [OUTPUT_DRIFT]: generated bindings at ${outPath} are out of date (input sha256:${inputDigest}, expected sha256:${expectedDigest}, actual sha256:${actualDigest})`,
      };
    }

    return {
      ok: true,
      mode,
      wasmPath,
      outPath,
      inputDigest,
      expectedDigest,
      actualDigest,
      message: `Bindings up to date: ${outPath} (input sha256:${inputDigest}, output sha256:${expectedDigest})`,
    };
  }

  try {
    const outDir = path.dirname(outPath);
    if (!fs.existsSync(outDir)) {
      fs.mkdirSync(outDir, { recursive: true });
    }
    fs.writeFileSync(outPath, expectedContent, 'utf8');
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      mode,
      wasmPath,
      outPath,
      inputDigest,
      expectedDigest,
      errorCode: 'IO_ERROR',
      message: `Error writing TypeScript types to ${outPath}: ${errMsg}`,
    };
  }

  return {
    ok: true,
    mode,
    wasmPath,
    outPath,
    inputDigest,
    expectedDigest,
    actualDigest: expectedDigest,
    message: `Successfully generated TypeScript types -> ${outPath} (input sha256:${inputDigest}, output sha256:${expectedDigest})`,
  };
}

export function createProgram(
  io: CliIo = { stdout: (msg) => console.log(msg), stderr: (msg) => console.error(msg) },
  onResult?: (result: GeneratorResult) => void,
): Command {
  const program = new Command();

  program
    .name('wasm-type-generator')
    .description(
      'Extract Soroban contract spec from WASM bytecode into TypeScript interface definitions',
    )
    .requiredOption('-w, --wasm <path>', 'Path to the compiled Soroban contract .wasm file')
    .requiredOption('-o, --out <path>', 'Path to output the generated TypeScript file (.ts or .d.ts)')
    .option(
      '--check',
      'Verify that the output file matches expected generated bindings without writing to disk',
      false,
    )
    .action((options: { wasm: string; out: string; check?: boolean }) => {
      const result = runGenerator({
        wasm: options.wasm,
        out: options.out,
        check: Boolean(options.check),
      });
      if (result.ok) {
        io.stdout(result.message);
      } else {
        io.stderr(result.message);
      }
      if (onResult) {
        onResult(result);
      } else if (!result.ok) {
        process.exit(1);
      }
    });

  return program;
}

export function runCli(
  argv: string[],
  io: CliIo = { stdout: (msg) => console.log(msg), stderr: (msg) => console.error(msg) },
): { exitCode: number; result?: GeneratorResult } {
  let captured: GeneratorResult | undefined;
  const program = createProgram(io, (res) => {
    captured = res;
  });
  program.exitOverride();
  program.configureOutput({
    writeOut: (str) => io.stdout(str.trimEnd()),
    writeErr: (str) => io.stderr(str.trimEnd()),
  });

  try {
    program.parse(argv);
  } catch (err: unknown) {
    const code = (err as { exitCode?: number })?.exitCode;
    return { exitCode: typeof code === 'number' ? code : 1, result: captured };
  }

  return { exitCode: captured?.ok ? 0 : 1, result: captured };
}

if (require.main === module) {
  const { exitCode } = runCli(process.argv);
  process.exit(exitCode);
}
