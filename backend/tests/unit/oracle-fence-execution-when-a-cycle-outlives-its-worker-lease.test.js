/**
 * Regression coverage for oracle lease fencing (#1718).
 *
 * The worker must renew ownership during a long cycle and must not start new
 * chain submissions after another instance owns the deployment lease. These
 * tests use the real migrated schema and block the stubbed RPC at the exact
 * submission boundary.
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
const DEPLOYMENT_ID = 'lease-fence-deployment';
const LEASE_KEY = { deployment_id: DEPLOYMENT_ID, name: 'oracle' };

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest();

const deferred = () => {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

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

const storeSeed = async (seed) => {
  const commitment = sha256(seed);
  await db('oracle_seeds').insert({
    deployment_id: DEPLOYMENT_ID,
    seed: seed.toString('hex'),
    commitment: commitment.toString('hex'),
    status: 'committed',
  });
  return commitment;
};

const makeSoroban = ({ events = [], cursor = null, invoke } = {}) => ({
  simulate: jest.fn(async () => 50),
  invoke:
    invoke || jest.fn(async () => ({ txHash: 'b'.repeat(64), returnValue: null, ledger: 101 })),
  getLatestLedger: jest.fn(async () => 90),
  getEvents: jest.fn(async () => ({ events, cursor })),
});

const makeOracle = (soroban, options = {}) =>
  createOracle({
    db,
    soroban,
    secretKey: ORACLE.secret(),
    rngContractId: RNG_ID,
    coinFlipContractId: COIN_FLIP_ID,
    minQueue: 20,
    deploymentId: DEPLOYMENT_ID,
    ...options,
  });

const invokedMethods = (soroban) => soroban.invoke.mock.calls.map(([, method]) => method);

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

describe('oracle worker lease fencing (#1718)', () => {
  test('a stale worker starts no further submissions after losing the lease, and the new owner recovers', async () => {
    const seed1 = crypto.randomBytes(32);
    const seed2 = crypto.randomBytes(32);
    const commitment1 = await storeSeed(seed1);
    const commitment2 = await storeSeed(seed2);
    const event1 = randomRequestedEvent({
      id: 'ev-1',
      requestId: 1,
      caller: COIN_FLIP_ID,
      commitment: commitment1,
    });
    const event2 = randomRequestedEvent({
      id: 'ev-2',
      requestId: 2,
      caller: COIN_FLIP_ID,
      commitment: commitment2,
    });

    const fulfillStarted = deferred();
    const releaseFulfill = deferred();
    const sorobanA = makeSoroban({
      events: [event1, event2],
      cursor: 'ev-2',
      invoke: jest.fn(async (_contractId, method) => {
        if (method === 'fulfill_random') {
          fulfillStarted.resolve();
          await releaseFulfill.promise;
        }
        return { txHash: 'b'.repeat(64), returnValue: null, ledger: 101 };
      }),
    });
    const oracleA = makeOracle(sorobanA, { leaseOwner: 'worker-a', leaseTtlMs: 60000 });

    const cycleA = oracleA.runCycle();
    await fulfillStarted.promise; // A is blocked inside its first chain submission

    // Let the lease expire while A is blocked, then let B take ownership.
    await db('oracle_leases')
      .where(LEASE_KEY)
      .update({ expires_at: Date.now() - 1000 });
    const sorobanB = makeSoroban({ events: [event1, event2], cursor: 'ev-2' });
    const oracleB = makeOracle(sorobanB, { leaseOwner: 'worker-b', leaseTtlMs: 60000 });
    await expect(oracleB.acquireLease()).resolves.toBe(true);

    releaseFulfill.resolve();
    await expect(cycleA).resolves.toBe(true);

    // A submitted fulfill_random before losing the lease, but it must not
    // start resolve_bet for that event or touch the second event/cursor.
    expect(invokedMethods(sorobanA)).toEqual(['fulfill_random']);
    expect(await db('oracle_cursors').where(LEASE_KEY).first()).toBeUndefined();

    const seed1Row = await db('oracle_seeds')
      .where({ deployment_id: DEPLOYMENT_ID, commitment: commitment1.toString('hex') })
      .first();
    const seed2Row = await db('oracle_seeds')
      .where({ deployment_id: DEPLOYMENT_ID, commitment: commitment2.toString('hex') })
      .first();
    expect(seed1Row.status).toBe('revealed'); // chain state is reflected for replay
    expect(seed2Row.status).toBe('committed'); // no further work was started

    // The new owner replays from the last saved cursor (none) and finishes
    // both events idempotently: resolve for the already-revealed seed, then
    // fulfil+resolve for the untouched seed.
    await expect(oracleB.runCycle()).resolves.toBe(true);
    expect(invokedMethods(sorobanB)).toEqual(['resolve_bet', 'fulfill_random', 'resolve_bet']);
    expect(await db('oracle_cursors').where(LEASE_KEY).first()).toMatchObject({ cursor: 'ev-2' });
    const recoveredSeed2 = await db('oracle_seeds')
      .where({ deployment_id: DEPLOYMENT_ID, commitment: commitment2.toString('hex') })
      .first();
    expect(recoveredSeed2.status).toBe('revealed');
    expect(String(recoveredSeed2.request_id)).toBe('2');
  });

  test('the lease is renewed between submissions during a long cycle', async () => {
    const seed = crypto.randomBytes(32);
    const commitment = await storeSeed(seed);
    const event = randomRequestedEvent({
      id: 'ev-1',
      requestId: 3,
      caller: COIN_FLIP_ID,
      commitment,
    });

    const soroban = makeSoroban({
      events: [event],
      cursor: 'ev-1',
      invoke: jest.fn(async (_contractId, method) => {
        if (method === 'fulfill_random') {
          // Simulate the lease being close to expiry in the middle of the
          // cycle; the next ownership assertion must renew it.
          await db('oracle_leases')
            .where(LEASE_KEY)
            .update({ expires_at: Date.now() + 1000 });
        }
        return { txHash: 'b'.repeat(64), returnValue: null, ledger: 101 };
      }),
    });
    const oracle = makeOracle(soroban, { leaseOwner: 'worker-a', leaseTtlMs: 60000 });

    await expect(oracle.runCycle()).resolves.toBe(true);

    const lease = await db('oracle_leases').where(LEASE_KEY).first();
    expect(lease.owner).toBe('worker-a');
    expect(Number(lease.expires_at)).toBeGreaterThan(Date.now() + 30000);
    expect(invokedMethods(soroban)).toEqual(['fulfill_random', 'resolve_bet']);
  });
});
