/**
 * Regression tests for retaining recoverable records when a
 * RandomRequested event arrives for a commitment with no stored seed
 * (#1720). The worker must persist the request's public identity before
 * advancing the event cursor, deduplicate repeated sightings, and offer an
 * explicit reconciliation that fulfils the original request exactly once
 * after the seed store is restored — without inventing a seed or exposing
 * unrevealed seed material.
 */
const crypto = require('crypto');
const StellarSdk = require('@stellar/stellar-sdk');

const mockLogger = { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() };
jest.mock('../../src/utils/logger', () => mockLogger);

const db = require('../../src/config/database');
const { createOracle } = require('../../src/services/oracle.worker');

const ORACLE = StellarSdk.Keypair.random();
const RNG_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 1));
const COIN_FLIP_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 2));

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest();

const randomRequestedEvent = ({ id, requestId, caller, commitment }) => ({
  id,
  txHash: 'a'.repeat(64),
  ledger: 100,
  inSuccessfulContractCall: true,
  topic: [
    StellarSdk.xdr.ScVal.scvSymbol('random_requested'),
    StellarSdk.nativeToScVal(BigInt(requestId), { type: 'u64' }),
    new StellarSdk.Address(caller).toScVal(),
  ],
  value: StellarSdk.xdr.ScVal.scvMap([
    new StellarSdk.xdr.ScMapEntry({
      key: StellarSdk.xdr.ScVal.scvSymbol('commitment'),
      val: StellarSdk.xdr.ScVal.scvBytes(commitment),
    }),
    new StellarSdk.xdr.ScMapEntry({
      key: StellarSdk.xdr.ScVal.scvSymbol('max'),
      val: StellarSdk.nativeToScVal(2n, { type: 'u64' }),
    }),
  ]),
});

const makeSoroban = ({ pages = [] } = {}) => ({
  simulate: jest.fn(async (_id, method) => {
    if (method === 'get_commitment_queue_len') return 50;
    throw new Error(`unexpected simulate ${method}`);
  }),
  invoke: jest.fn(async () => ({ txHash: 'b'.repeat(64), returnValue: null, ledger: 101 })),
  getLatestLedger: jest.fn(async () => 90),
  getEvents: jest.fn(async () => pages.shift() || { events: [], cursor: null }),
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

const invokeCalls = (soroban, method) => soroban.invoke.mock.calls.filter(([, m]) => m === method);

const unresolvedRows = () => db('unresolved_oracle_requests').select('*').orderBy('id');

beforeAll(async () => {
  await db.migrate.latest();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await db('oracle_seeds').del();
  await db('worker_cursors').del();
  await db('worker_leases').del();
  await db('unresolved_oracle_requests').del();
});

afterAll(async () => {
  await db.destroy();
});

describe('oracle — unresolved request retention (#1720)', () => {
  test('a request with no stored seed is retained before the cursor advances', async () => {
    const commitment = sha256(crypto.randomBytes(32)); // seed never stored
    const soroban = makeSoroban({
      pages: [
        {
          events: [
            randomRequestedEvent({
              id: 'ev-1',
              requestId: 42,
              caller: COIN_FLIP_ID,
              commitment,
            }),
          ],
          cursor: 'ev-1',
        },
      ],
    });

    const oracle = makeOracle(soroban);
    await oracle.processRequests();

    // The cursor advanced, but the request is recoverable.
    expect(
      await db('oracle_cursors')
        .where({ name: 'oracle', deployment_id: oracle.config.deploymentId })
        .first()
    ).toMatchObject({
      cursor: 'ev-1',
    });
    const rows = await unresolvedRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      rng_contract_id: RNG_ID,
      caller: COIN_FLIP_ID,
      commitment: commitment.toString('hex'),
      event_id: 'ev-1',
      attempts: 0,
    });
    expect(String(rows[0].request_id)).toBe('42');
    // No seed material is retained: the row has no seed column at all.
    expect(rows[0]).not.toHaveProperty('seed');
    // And nothing was fulfilled or resolved.
    expect(invokeCalls(soroban, 'fulfill_random')).toHaveLength(0);
    expect(invokeCalls(soroban, 'resolve_bet')).toHaveLength(0);
  });

  test('repeated sightings of the same request deduplicate into one row', async () => {
    const commitment = sha256(crypto.randomBytes(32));
    const soroban = makeSoroban({
      pages: [
        {
          events: [
            randomRequestedEvent({ id: 'ev-1', requestId: 7, caller: COIN_FLIP_ID, commitment }),
            randomRequestedEvent({ id: 'ev-2', requestId: 7, caller: COIN_FLIP_ID, commitment }),
          ],
          cursor: 'ev-2',
        },
      ],
    });

    await makeOracle(soroban).processRequests();

    const rows = await unresolvedRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].event_id).toBe('ev-2'); // latest sighting wins
  });

  test('reconciliation fulfils the original request exactly once after the seed returns', async () => {
    const seed = crypto.randomBytes(32);
    const commitment = sha256(seed);
    const soroban = makeSoroban({
      pages: [
        {
          events: [
            randomRequestedEvent({
              id: 'ev-1',
              requestId: 42,
              caller: COIN_FLIP_ID,
              commitment,
            }),
          ],
          cursor: 'ev-1',
        },
      ],
    });
    const oracle = makeOracle(soroban);
    await oracle.processRequests();
    expect(await unresolvedRows()).toHaveLength(1);

    // The seed store is restored (e.g. from backup) after the cursor moved on.
    await db('oracle_seeds').insert({
      deployment_id: oracle.config.deploymentId,
      seed: seed.toString('hex'),
      commitment: commitment.toString('hex'),
      status: 'committed',
    });

    await expect(oracle.reconcileUnresolvedRequests()).resolves.toEqual({
      pending: 1,
      resolved: 1,
    });

    // The original request was fulfilled with its own seed and resolved.
    const fulfils = invokeCalls(soroban, 'fulfill_random');
    expect(fulfils).toHaveLength(1);
    const fulfilArgs = fulfils[0][2].map((arg) => StellarSdk.scValToNative(arg));
    expect(fulfilArgs[1]).toBe(COIN_FLIP_ID);
    expect(fulfilArgs[2]).toBe(42n);
    expect(Buffer.from(fulfilArgs[3]).equals(seed)).toBe(true);
    expect(invokeCalls(soroban, 'resolve_bet')).toHaveLength(1);

    const seedRow = await db('oracle_seeds')
      .where({ commitment: commitment.toString('hex') })
      .first();
    expect(seedRow.status).toBe('revealed');
    expect(String(seedRow.request_id)).toBe('42');
    expect(await unresolvedRows()).toHaveLength(0);

    // Reconciling again is a no-op: the request is never fulfilled twice.
    await expect(oracle.reconcileUnresolvedRequests()).resolves.toEqual({
      pending: 0,
      resolved: 0,
    });
    expect(invokeCalls(soroban, 'fulfill_random')).toHaveLength(1);
  });

  test('retention never removes an unresolved request and never invents a seed', async () => {
    const commitment = sha256(crypto.randomBytes(32));
    const soroban = makeSoroban({
      pages: [
        {
          events: [
            randomRequestedEvent({ id: 'ev-1', requestId: 9, caller: COIN_FLIP_ID, commitment }),
          ],
          cursor: 'ev-1',
        },
      ],
    });
    const oracle = makeOracle(soroban);
    await oracle.processRequests();

    // Two reconciliation passes while the seed is still missing.
    await oracle.reconcileUnresolvedRequests();
    await oracle.reconcileUnresolvedRequests();

    const rows = await unresolvedRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].attempts).toBe(2);
    expect(invokeCalls(soroban, 'fulfill_random')).toHaveLength(0);

    // Diagnostics carry the public commitment but no seed material: every
    // 64-char hex string in the logs is the commitment itself.
    const logged = JSON.stringify([
      mockLogger.error.mock.calls,
      mockLogger.info.mock.calls,
      mockLogger.warn.mock.calls,
    ]);
    expect(logged).toContain(commitment.toString('hex'));
    const hexStrings = logged.match(/[0-9a-f]{64}/g) || [];
    for (const hex of hexStrings) {
      expect(hex).toBe(commitment.toString('hex'));
    }
  });
});
