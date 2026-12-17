/**
 * Regression coverage for deployment-scoped oracle state (#1719).
 *
 * Uses the real migrated SQLite schema and a stubbed Soroban RPC so the
 * database boundary under test is the same one production uses.
 */
const crypto = require('crypto');
const StellarSdk = require('@stellar/stellar-sdk');

const mockLogger = { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() };
jest.mock('../../src/utils/logger', () => mockLogger);

const db = require('../../src/config/database');
const { createOracle } = require('../../src/services/oracle.worker');

const ORACLE = StellarSdk.Keypair.random();
const RNG_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 1));
const RNG_ID_ALT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
const COIN_FLIP_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 2));
const DEPLOYMENT_A = 'network-a:rng-a';
const DEPLOYMENT_B = 'network-b:rng-b';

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

const storeSeed = async ({
  deploymentId,
  seed,
  commitment,
  requestId = null,
  status = 'committed',
}) => {
  await db('oracle_seeds').insert({
    deployment_id: deploymentId,
    seed: seed.toString('hex'),
    commitment: commitment.toString('hex'),
    request_id: requestId,
    status,
  });
};

const makeSoroban = ({ pages = [] } = {}) => ({
  simulate: jest.fn(async () => 50),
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
    minQueue: 20,
    ...options,
  });

const invokeCalls = (soroban, method) =>
  soroban.invoke.mock.calls
    .filter(([, m]) => m === method)
    .map(([contractId, , args]) => ({
      contractId,
      args: args.map((arg) => StellarSdk.scValToNative(arg)),
    }));

beforeAll(async () => {
  await db.migrate.latest();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await db('oracle_seeds').del();
  await db('oracle_cursors').del();
  await db('oracle_leases').del();
});

afterAll(async () => {
  await db.destroy();
});

describe('oracle deployment namespace (#1719)', () => {
  test('two deployment identities keep the same request id and commitment isolated', async () => {
    const seed = crypto.randomBytes(32);
    const commitment = sha256(seed);
    await storeSeed({ deploymentId: DEPLOYMENT_A, seed, commitment });
    await storeSeed({ deploymentId: DEPLOYMENT_B, seed, commitment });

    const eventA = randomRequestedEvent({
      id: 'ev-a',
      requestId: 42,
      caller: COIN_FLIP_ID,
      commitment,
    });
    const eventB = randomRequestedEvent({
      id: 'ev-b',
      requestId: 42,
      caller: COIN_FLIP_ID,
      commitment,
    });
    const sorobanA = makeSoroban({ pages: [{ events: [eventA], cursor: 'ev-a' }] });
    const sorobanB = makeSoroban({ pages: [{ events: [eventB], cursor: 'ev-b' }] });
    const oracleA = makeOracle(sorobanA, {
      deploymentId: DEPLOYMENT_A,
      leaseOwner: 'worker-a',
    });
    const oracleB = makeOracle(sorobanB, {
      deploymentId: DEPLOYMENT_B,
      leaseOwner: 'worker-b',
    });

    await expect(oracleA.runCycle()).resolves.toBe(true);
    await expect(oracleB.runCycle()).resolves.toBe(true);

    const seedRows = await db('oracle_seeds')
      .where({ commitment: commitment.toString('hex') })
      .orderBy('deployment_id');
    expect(seedRows).toHaveLength(2);
    expect(seedRows.map((row) => row.deployment_id)).toEqual([DEPLOYMENT_A, DEPLOYMENT_B]);
    for (const row of seedRows) {
      expect(row.status).toBe('revealed');
      expect(String(row.request_id)).toBe('42');
    }

    expect(invokeCalls(sorobanA, 'fulfill_random').map((c) => c.args[2])).toEqual([42n]);
    expect(invokeCalls(sorobanB, 'fulfill_random').map((c) => c.args[2])).toEqual([42n]);

    const cursors = await db('oracle_cursors').orderBy('deployment_id');
    expect(cursors).toEqual([
      expect.objectContaining({ deployment_id: DEPLOYMENT_A, name: 'oracle', cursor: 'ev-a' }),
      expect.objectContaining({ deployment_id: DEPLOYMENT_B, name: 'oracle', cursor: 'ev-b' }),
    ]);

    const leases = await db('oracle_leases').orderBy('deployment_id');
    expect(leases).toEqual([
      expect.objectContaining({ deployment_id: DEPLOYMENT_A, owner: 'worker-a' }),
      expect.objectContaining({ deployment_id: DEPLOYMENT_B, owner: 'worker-b' }),
    ]);
  });

  test('a restarted worker with a changed RNG contract cannot consume the old cursor or seed', async () => {
    const seed = crypto.randomBytes(32);
    const commitment = sha256(seed);

    const sorobanA = makeSoroban({
      pages: [
        {
          events: [
            randomRequestedEvent({
              id: 'ev-old',
              requestId: 9,
              caller: COIN_FLIP_ID,
              commitment,
            }),
          ],
          cursor: 'ev-old',
        },
      ],
    });
    const oracleA = makeOracle(sorobanA, { rngContractId: RNG_ID, leaseOwner: 'worker-a' });
    await storeSeed({ deploymentId: oracleA.config.deploymentId, seed, commitment });
    await expect(oracleA.runCycle()).resolves.toBe(true);

    const oldCursor = await db('oracle_cursors')
      .where({ deployment_id: oracleA.config.deploymentId, name: 'oracle' })
      .first();
    expect(oldCursor.cursor).toBe('ev-old');

    // Same database, same event bytes, but a different RNG contract deployment.
    const sorobanB = makeSoroban({
      pages: [
        {
          events: [
            randomRequestedEvent({
              id: 'ev-new',
              requestId: 9,
              caller: COIN_FLIP_ID,
              commitment,
            }),
          ],
          cursor: 'ev-new',
        },
      ],
    });
    const oracleB = makeOracle(sorobanB, {
      rngContractId: RNG_ID_ALT,
      leaseOwner: 'worker-b',
    });
    expect(oracleB.config.deploymentId).not.toBe(oracleA.config.deploymentId);
    await expect(oracleB.runCycle()).resolves.toBe(true);

    const queryB = sorobanB.getEvents.mock.calls[0][0];
    expect(queryB.cursor).toBeUndefined();
    expect(queryB.startLedger).toBe(90);
    expect(sorobanB.invoke).not.toHaveBeenCalled();

    const seedRows = await db('oracle_seeds').where({ commitment: commitment.toString('hex') });
    expect(seedRows).toHaveLength(1);
    expect(seedRows[0].deployment_id).toBe(oracleA.config.deploymentId);
    expect(seedRows[0].status).toBe('revealed');
    expect(String(seedRows[0].request_id)).toBe('9');

    const cursorB = await db('oracle_cursors')
      .where({ deployment_id: oracleB.config.deploymentId, name: 'oracle' })
      .first();
    expect(cursorB.cursor).toBe('ev-new');
  });
});
