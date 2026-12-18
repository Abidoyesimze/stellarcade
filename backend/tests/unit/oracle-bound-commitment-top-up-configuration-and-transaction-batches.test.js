/**
 * Regression tests for bounding the oracle's commitment top-up (#1721):
 * ORACLE_MIN_QUEUE and the on-chain queue length must be validated as
 * bounded safe integers before any seed is generated, and each
 * commit_seeds transaction carries at most MAX_COMMIT_BATCH_SIZE
 * commitments. A failed batch keeps its oracle_seeds rows as recovery
 * context instead of being regenerated blindly.
 */
const crypto = require('crypto');
const StellarSdk = require('@stellar/stellar-sdk');

const mockLogger = { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() };
jest.mock('../../src/utils/logger', () => mockLogger);

const db = require('../../src/config/database');
const { createOracle, MAX_COMMIT_BATCH_SIZE } = require('../../src/services/oracle.worker');

const ORACLE = StellarSdk.Keypair.random();
const RNG_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 1));
const COIN_FLIP_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 2));

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest();

const makeSoroban = ({ queueLen = 50 } = {}) => ({
  simulate: jest.fn(async (_id, method) => {
    if (method === 'get_commitment_queue_len') return queueLen;
    throw new Error(`unexpected simulate ${method}`);
  }),
  invoke: jest.fn(async () => ({ txHash: 'b'.repeat(64), returnValue: null, ledger: 101 })),
  getLatestLedger: jest.fn(async () => 90),
  getEvents: jest.fn(async () => ({ events: [], cursor: null })),
});

const makeOracle = (soroban, options = {}) =>
  createOracle({
    db,
    soroban,
    secretKey: ORACLE.secret(),
    rngContractId: RNG_ID,
    coinFlipContractId: COIN_FLIP_ID,
    ...options,
  });

const commitSeedCalls = (soroban) =>
  soroban.invoke.mock.calls.filter(([, method]) => method === 'commit_seeds');

beforeAll(async () => {
  await db.migrate.latest();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await db('oracle_seeds').del();
  await db('worker_cursors').del();
  await db('worker_leases').del();
});

afterAll(async () => {
  await db.destroy();
});

describe('oracle top-up — configuration bounds (#1721)', () => {
  test.each([0, -5, 2.5, Number.MAX_SAFE_INTEGER + 1, 'abc', NaN, Infinity])(
    'rejects invalid minQueue %p before any seed is generated',
    (minQueue) => {
      const soroban = makeSoroban();
      expect(() => makeOracle(soroban, { minQueue })).toThrow(
        expect.objectContaining({ code: 'ORACLE_INVALID_CONFIG' })
      );
      expect(soroban.simulate).not.toHaveBeenCalled();
      expect(soroban.invoke).not.toHaveBeenCalled();
    }
  );

  test('accepts the boundary values 1 and MAX_MIN_QUEUE', async () => {
    const soroban = makeSoroban({ queueLen: 50 });
    await expect(makeOracle(soroban, { minQueue: 1 }).topUpQueue()).resolves.toBe(0);
    // minQueue = MAX_MIN_QUEUE with a queue already at the threshold does no work.
    const { MAX_MIN_QUEUE } = require('../../src/services/oracle.worker');
    const full = makeSoroban({ queueLen: MAX_MIN_QUEUE });
    await expect(makeOracle(full, { minQueue: MAX_MIN_QUEUE }).topUpQueue()).resolves.toBe(0);
    expect(full.invoke).not.toHaveBeenCalled();
  });

  test.each([NaN, -1, 1.5, 'not-a-number', 0x100000000, Infinity])(
    'rejects invalid on-chain queue length %p before seed generation',
    async (queueLen) => {
      const soroban = makeSoroban({ queueLen });
      await expect(makeOracle(soroban, { minQueue: 20 }).topUpQueue()).rejects.toThrow(
        expect.objectContaining({ code: 'ORACLE_INVALID_QUEUE_LEN' })
      );
      expect(soroban.invoke).not.toHaveBeenCalled();
      expect(await db('oracle_seeds').count('* as n').first()).toMatchObject({ n: 0 });
    }
  );
});

describe('oracle top-up — bounded commit batches (#1721)', () => {
  test('a large legitimate deficit is filled in batches of at most the batch cap', async () => {
    // minQueue 150 → refill target 300, queue empty → 300 seeds in 3 batches.
    const soroban = makeSoroban({ queueLen: 0 });

    const committed = await makeOracle(soroban, { minQueue: 150 }).topUpQueue();

    expect(committed).toBe(300);
    const calls = commitSeedCalls(soroban);
    expect(calls).toHaveLength(Math.ceil(300 / MAX_COMMIT_BATCH_SIZE));
    for (const [, , args] of calls) {
      const commitments = StellarSdk.scValToNative(args[1]);
      expect(commitments.length).toBeLessThanOrEqual(MAX_COMMIT_BATCH_SIZE);
      expect(commitments.length).toBeGreaterThan(0);
    }
    const rows = await db('oracle_seeds').select('commitment');
    expect(rows).toHaveLength(300);
    // Every on-chain commitment corresponds to a stored seed.
    const onChain = calls.flatMap(([, , args]) => StellarSdk.scValToNative(args[1]));
    expect(onChain.map((c) => Buffer.from(c).toString('hex')).sort()).toEqual(
      rows.map((r) => r.commitment).sort()
    );
  });

  test('a failed batch keeps its seed rows and the next cycle tops up only the remainder', async () => {
    // Stateful queue length: each successful commit_seeds grows it.
    let queueLen = 0;
    const soroban = makeSoroban();
    soroban.simulate.mockImplementation(async (_id, method) => {
      if (method === 'get_commitment_queue_len') return queueLen;
      throw new Error(`unexpected simulate ${method}`);
    });
    let failSecondBatch = true;
    soroban.invoke.mockImplementation(async (_id, method, args) => {
      if (method !== 'commit_seeds') throw new Error(`unexpected invoke ${method}`);
      const commitments = StellarSdk.scValToNative(args[1]);
      if (failSecondBatch && commitments.length === MAX_COMMIT_BATCH_SIZE && queueLen > 0) {
        failSecondBatch = false;
        throw new Error('RPC dropped the second batch');
      }
      queueLen += commitments.length;
      return { txHash: 'b'.repeat(64), returnValue: null, ledger: 101 };
    });

    // minQueue 150, empty queue → batches of 100 + 100 + 100; the second
    // batch's transaction fails after its rows were written.
    await expect(makeOracle(soroban, { minQueue: 150 }).topUpQueue()).rejects.toThrow(
      'RPC dropped the second batch'
    );

    // Recovery context: the failed batch's rows are still stored, committed
    // status, with valid seed/commitment pairs — not deleted or regenerated.
    const retained = await db('oracle_seeds').select('seed', 'commitment', 'status');
    expect(retained).toHaveLength(200);
    for (const row of retained) {
      expect(row.status).toBe('committed');
      expect(sha256(Buffer.from(row.seed, 'hex')).toString('hex')).toBe(row.commitment);
    }

    // Next cycle re-reads the queue length (100 landed) and fills only the
    // remaining deficit with new seeds.
    const committed = await makeOracle(soroban, { minQueue: 150 }).topUpQueue();
    expect(committed).toBe(200);
    expect(queueLen).toBe(300);
    const allRows = await db('oracle_seeds').select('commitment');
    expect(allRows).toHaveLength(400); // 200 retained + 200 fresh
  });
});
