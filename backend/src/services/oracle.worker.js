/**
 * RNG oracle worker.
 *
 * Keeps the random-generator contract's seed commitment queue topped up,
 * fulfils RandomRequested events with the seed whose sha256 was committed
 * for that request, and then resolves the coin-flip game the request belongs
 * to.
 *
 * Seed lifecycle (oracle_seeds.status):
 *   committed → bound (a RandomRequested event popped this commitment)
 *             → revealed (fulfill_random accepted the seed)
 *
 * A seed that is not yet revealed is a secret: it is never logged, never
 * returned by an API, and never put into an error message.
 *
 * Lease fencing bounds how far a stale worker can go, but it cannot cancel a
 * transaction that was already submitted: once soroban.invoke sends a
 * transaction, the chain may still include it. Replay safety therefore comes
 * from the contracts' idempotent errors (AlreadyFulfilled /
 * GameAlreadyResolved) and from saving the event cursor only after handling.
 */
const crypto = require('crypto');
const StellarSdk = require('@stellar/stellar-sdk');
const logger = require('../utils/logger');
const { createGameRegistry } = require('../config/games');
const {
  network: configuredNetwork,
  passphrase: configuredPassphrase,
} = require('../config/stellar');

const CURSOR_NAME = 'oracle';
const RANDOM_REQUESTED_TOPIC = 'random_requested';
// Name of the row in oracle_leases that elects a single oracle instance per
// deployment.
const LEASE_NAME = 'oracle';
const DEPLOYMENT_ID_MAX_LENGTH = 128;

// random-generator Error discriminants (contracts/random-generator/src/lib.rs).
const RNG_ERROR_ALREADY_FULFILLED = 7;
// coin-flip Error discriminants (contracts/coin-flip/src/lib.rs).
const COIN_FLIP_ERROR_GAME_ALREADY_RESOLVED = 8;

const DEFAULT_MIN_QUEUE = 20;
const DEFAULT_POLL_INTERVAL_MS = 5000;
// The lease is renewed at the start of every cycle; it only has to outlive a
// cycle so a crashed instance's lease expires and another can take over.
const DEFAULT_LEASE_TTL_MS = 60000;
// Upper bound on how long stop() waits for an in-flight cycle during shutdown.
const DEFAULT_SHUTDOWN_DEADLINE_MS = 10000;
const EVENT_PAGE_LIMIT = 100;

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sha256Text = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

const symbolTopic = (name) => StellarSdk.xdr.ScVal.scvSymbol(name).toXDR('base64');

const u64 = (value) => StellarSdk.nativeToScVal(BigInt(value), { type: 'u64' });

const loadCursor = async (db, name, deploymentId) => {
  const row = await db('oracle_cursors').where({ name, deployment_id: deploymentId }).first();
  return row ? row.cursor : null;
};

const saveCursor = async (db, name, cursor, deploymentId) => {
  await db('oracle_cursors')
    .insert({ name, cursor, deployment_id: deploymentId, updated_at: db.fn.now() })
    .onConflict(['deployment_id', 'name'])
    .merge({ cursor, updated_at: db.fn.now() });
};

/**
 * Decodes a random-generator RandomRequested event.
 * Topics: [random_requested, request_id: u64, caller: Address]
 * Data: { max: u64, commitment: BytesN<32> }
 */
const decodeRandomRequested = (event) => {
  const [nameVal, requestIdVal, callerVal] = event.topic;
  if (StellarSdk.scValToNative(nameVal) !== RANDOM_REQUESTED_TOPIC) {
    return null;
  }
  const data = StellarSdk.scValToNative(event.value);
  return {
    requestId: StellarSdk.scValToNative(requestIdVal).toString(),
    caller: StellarSdk.scValToNative(callerVal),
    commitment: Buffer.from(data.commitment).toString('hex'),
  };
};

/**
 * Builds an error that is safe to log: it carries the RPC/contract error codes
 * but never the original message, which can echo invocation arguments (and so
 * an unrevealed seed) back from simulation diagnostics.
 */
const sanitizedInvokeError = (method, requestId, err) => {
  const safe = new Error(
    `${method} failed for request ${requestId} (code=${err.code || 'UNKNOWN'}, ` +
      `contractError=${err.contractErrorCode ?? 'none'})`
  );
  safe.code = err.code;
  safe.contractErrorCode = err.contractErrorCode;
  return safe;
};

/**
 * Explicit boundary for all oracle-owned database state. The default identity
 * combines the configured Stellar network, the network passphrase fingerprint
 * (so a custom passphrase cannot collide with a well-known network name) and
 * the RNG contract id. ORACLE_DEPLOYMENT_ID / options.deploymentId may
 * override it for operators and tests.
 */
const resolveDeploymentId = (options, env, rngContractId) => {
  const explicit = options.deploymentId || env.ORACLE_DEPLOYMENT_ID;
  if (explicit) return explicit;

  const network = options.network || env.STELLAR_NETWORK || configuredNetwork || 'testnet';
  const passphrase = options.networkPassphrase || env.NETWORK_PASSPHRASE || configuredPassphrase;
  const networkFingerprint = sha256Text(passphrase).slice(0, 16);
  return `${network}:${networkFingerprint}:${rngContractId}`;
};

class OracleLeaseLostError extends Error {
  constructor() {
    super('Oracle lease ownership was lost during the cycle');
    this.name = 'OracleLeaseLostError';
    this.code = 'ORACLE_LEASE_LOST';
  }
}

/**
 * Per-cycle fencing guard. Every assertion renews the lease, so a long cycle
 * keeps ownership while it is still the rightful holder; once another
 * instance owns the row (or renewal fails), the guard latches and no further
 * work is started from this cycle.
 */
const createLeaseGuard = (acquireLease) => {
  let lost = false;
  return {
    get lost() {
      return lost;
    },
    assertOwned: async () => {
      if (lost) throw new OracleLeaseLostError();
      let owned;
      try {
        owned = await acquireLease();
      } catch (err) {
        lost = true;
        throw err;
      }
      if (!owned) {
        lost = true;
        throw new OracleLeaseLostError();
      }
    },
  };
};

const resolveConfig = (options = {}) => {
  const env = process.env;
  const secret = options.secretKey || env.ORACLE_SECRET_KEY;
  const rngContractId = options.rngContractId || env.RANDOM_GENERATOR_CONTRACT_ID;
  const coinFlipContractId = options.coinFlipContractId || env.COIN_FLIP_CONTRACT_ID;
  const diceRollContractId = options.diceRollContractId || env.DICE_ROLL_CONTRACT_ID;

  const missing = [];
  if (!secret) missing.push('ORACLE_SECRET_KEY');
  if (!rngContractId) missing.push('RANDOM_GENERATOR_CONTRACT_ID');
  if (!coinFlipContractId) missing.push('COIN_FLIP_CONTRACT_ID');
  if (missing.length > 0) {
    const error = new Error(`Oracle worker is not configured: missing ${missing.join(', ')}`);
    error.code = 'ORACLE_NOT_CONFIGURED';
    throw error;
  }

  const minQueue = Number(options.minQueue ?? env.ORACLE_MIN_QUEUE ?? DEFAULT_MIN_QUEUE);
  const startLedger = options.startLedger ?? env.ORACLE_START_LEDGER;
  const leaseTtlMs = Number(options.leaseTtlMs ?? env.ORACLE_LEASE_TTL_MS ?? DEFAULT_LEASE_TTL_MS);
  const deploymentId = resolveDeploymentId(options, env, rngContractId);

  if (deploymentId.length > DEPLOYMENT_ID_MAX_LENGTH) {
    const error = new Error('Oracle deployment identity exceeds 128 characters');
    error.code = 'ORACLE_NOT_CONFIGURED';
    throw error;
  }

  return {
    keypair: StellarSdk.Keypair.fromSecret(secret),
    rngContractId,
    deploymentId,
    coinFlipContractId,
    diceRollContractId,
    gameRegistry:
      options.gameRegistry || createGameRegistry({ coinFlipContractId, diceRollContractId }),
    minQueue: Number.isInteger(minQueue) && minQueue > 0 ? minQueue : DEFAULT_MIN_QUEUE,
    startLedger: startLedger ? Number(startLedger) : null,
    // A process-unique owner id so a stale lease is always distinguishable
    // from the live holder (#1578).
    leaseOwner: options.leaseOwner || `${process.pid}:${crypto.randomUUID()}`,
    leaseTtlMs: Number.isInteger(leaseTtlMs) && leaseTtlMs > 0 ? leaseTtlMs : DEFAULT_LEASE_TTL_MS,
  };
};

/**
 * Creates the oracle's operations bound to a config and its dependencies.
 * `db` and `soroban` are injectable so the worker can be tested against an
 * in-memory database and a stubbed RPC.
 */
const createOracle = (options = {}) => {
  const config = resolveConfig(options);
  const db = options.db || require('../config/database');
  const soroban = options.soroban || require('./soroban.service');
  const { keypair, rngContractId, deploymentId, gameRegistry, minQueue, leaseOwner, leaseTtlMs } =
    config;
  const oracleAddress = () => new StellarSdk.Address(keypair.publicKey()).toScVal();

  /**
   * Acquires or renews this process's lease on the oracle job. Returns true
   * only for the one process allowed to run the cycle:
   *
   *  - The UPDATE matches a free (expired) lease or one this process already
   *    owns, so a live lease held by another process is never stolen.
   *  - When no row exists yet, the INSERT races on the deployment-scoped
   *    unique key and exactly one process wins; the losers are ignored.
   *  - The final read confirms which owner won, so a process that lost the
   *    race never proceeds.
   *
   * @returns {Promise<boolean>} true when this process owns the lease
   */
  const acquireLease = async () => {
    const now = Date.now();
    const expiresAt = now + leaseTtlMs;
    const leaseKey = { name: LEASE_NAME, deployment_id: deploymentId };

    const renewed = await db('oracle_leases')
      .where(leaseKey)
      .andWhere(function () {
        this.where('expires_at', '<=', now).orWhere('owner', leaseOwner);
      })
      .update({ owner: leaseOwner, expires_at: expiresAt, updated_at: db.fn.now() });
    if (renewed > 0) return true;

    await db('oracle_leases')
      .insert({
        ...leaseKey,
        owner: leaseOwner,
        expires_at: expiresAt,
        updated_at: db.fn.now(),
      })
      .onConflict(['deployment_id', 'name'])
      .ignore();

    const row = await db('oracle_leases').where(leaseKey).first();
    return Boolean(row && row.owner === leaseOwner && Number(row.expires_at) > now);
  };

  /**
   * Runs one chain submission only after proving this cycle still owns the
   * deployment lease. A lease guard is supplied by runCycle; direct calls in
   * tests may omit it.
   */
  const invokeWithLease = async (lease, contractId, method, args) => {
    if (lease) await lease.assertOwned();
    return soroban.invoke(contractId, method, args, keypair);
  };

  /**
   * Commits a new batch of seeds when the on-chain queue drops below
   * minQueue. Seeds are written to the database before the commit_seeds
   * transaction is sent, so a crash after the transaction lands can never
   * leave an on-chain commitment whose seed is lost. A batch whose
   * transaction failed leaves inert rows: their commitments are not on-chain,
   * so no request can ever bind them.
   *
   * @returns {Promise<number>} number of seeds committed
   */
  const topUpQueue = async (lease) => {
    const queueLen = Number(await soroban.simulate(rngContractId, 'get_commitment_queue_len'));
    if (queueLen >= minQueue) return 0;
    if (lease) await lease.assertOwned();

    const count = minQueue * 2 - queueLen;
    const rows = [];
    for (let i = 0; i < count; i += 1) {
      const seed = crypto.randomBytes(32);
      rows.push({
        deployment_id: deploymentId,
        seed: seed.toString('hex'),
        commitment: sha256Hex(seed),
        status: 'committed',
      });
    }
    await db('oracle_seeds').insert(rows);

    const commitments = StellarSdk.xdr.ScVal.scvVec(
      rows.map((row) => StellarSdk.xdr.ScVal.scvBytes(Buffer.from(row.commitment, 'hex')))
    );
    const { txHash } = await invokeWithLease(lease, rngContractId, 'commit_seeds', [
      oracleAddress(),
      commitments,
    ]);
    logger.info('Oracle committed seed batch', { count, queueLenBefore: queueLen, txHash });
    return count;
  };

  const fulfil = async (seedRow, requestId, caller, lease) => {
    if (lease) await lease.assertOwned();
    try {
      const { txHash } = await soroban.invoke(
        rngContractId,
        'fulfill_random',
        [
          oracleAddress(),
          new StellarSdk.Address(caller).toScVal(),
          u64(requestId),
          StellarSdk.xdr.ScVal.scvBytes(Buffer.from(seedRow.seed, 'hex')),
        ],
        keypair
      );
      logger.info('Oracle fulfilled randomness request', { requestId, txHash });
    } catch (err) {
      if (err.contractErrorCode !== RNG_ERROR_ALREADY_FULFILLED) {
        throw sanitizedInvokeError('fulfill_random', requestId, err);
      }
      logger.info('Randomness request was already fulfilled', { requestId });
    }
    await db('oracle_seeds')
      .where({ id: seedRow.id })
      .update({ status: 'revealed', updated_at: db.fn.now() });
  };

  const resolveGame = async (game, gameId, lease) => {
    if (lease) await lease.assertOwned();
    try {
      const { txHash } = await soroban.invoke(
        game.contractId,
        game.resolveMethod,
        [u64(gameId)],
        keypair
      );
      logger.info('Oracle resolved game', { game: game.name, gameId, txHash });
    } catch (err) {
      if (err.contractErrorCode !== game.alreadyResolvedErrorCode) {
        throw sanitizedInvokeError(game.resolveMethod, gameId, err);
      }
      logger.info('Game was already resolved', { game: game.name, gameId });
    }
  };

  /**
   * Handles one RandomRequested event. Throws on a retryable failure so the
   * caller does not advance the cursor past it.
   */
  const handleRandomRequested = async (event, lease) => {
    const request = decodeRandomRequested(event);
    if (!request) return;
    const { requestId, caller, commitment } = request;

    const seedRow = await db('oracle_seeds')
      .where({ deployment_id: deploymentId, commitment })
      .first();
    if (!seedRow) {
      // Not ours (or the seed store was lost); nothing this oracle can do.
      logger.error('No stored seed for requested commitment; skipping', { requestId, commitment });
      return;
    }
    if (seedRow.request_id !== null && String(seedRow.request_id) !== requestId) {
      // Never reveal one seed for two requests.
      logger.error('Commitment is already bound to another request; skipping', {
        requestId,
        commitment,
      });
      return;
    }

    if (seedRow.status === 'committed') {
      await db('oracle_seeds')
        .where({ id: seedRow.id })
        .update({ status: 'bound', request_id: requestId, updated_at: db.fn.now() });
    }

    if (seedRow.status !== 'revealed') {
      await fulfil(seedRow, requestId, caller, lease);
    }

    const game = gameRegistry[caller];
    if (!game) {
      logger.warn('Randomness request came from an unregistered game; skipping resolution', {
        caller,
        requestId,
      });
      return;
    }
    await resolveGame(game, requestId, lease);
  };

  /**
   * Polls RandomRequested events from the saved cursor and handles each one,
   * saving the cursor after every handled event so a restart resumes exactly
   * where processing stopped.
   *
   * @returns {Promise<number>} number of events handled
   */
  const processRequests = async (lease) => {
    const cursor = await loadCursor(db, CURSOR_NAME, deploymentId);
    const query = {
      contractIds: [rngContractId],
      topics: [[symbolTopic(RANDOM_REQUESTED_TOPIC), '*', '*']],
      limit: EVENT_PAGE_LIMIT,
    };
    if (cursor) {
      query.cursor = cursor;
    } else {
      query.startLedger = config.startLedger || (await soroban.getLatestLedger());
    }

    const { events, cursor: nextCursor } = await soroban.getEvents(query);
    let handled = 0;
    for (const event of events) {
      if (lease) await lease.assertOwned();
      if (event.inSuccessfulContractCall !== false) {
        await handleRandomRequested(event, lease);
      }
      if (lease) await lease.assertOwned();
      await saveCursor(db, CURSOR_NAME, event.id, deploymentId);
      handled += 1;
    }
    if (nextCursor) {
      if (lease) await lease.assertOwned();
      await saveCursor(db, CURSOR_NAME, nextCursor, deploymentId);
    }
    return handled;
  };

  /**
   * Runs one full cycle, but only while this process holds the lease. Every
   * other instance skips, so two workers sharing a database never top up the
   * queue or bind/reveal a seed at the same time (#1578). Inside the cycle a
   * guard renews ownership before each unit of work and before every new
   * chain submission, so a cycle that outlives its lease stops instead of
   * racing the new owner (#1718).
   *
   * @returns {Promise<boolean>} true when the cycle ran (this process owns the lease)
   */
  const runCycle = async () => {
    let owned;
    try {
      owned = await acquireLease();
    } catch (err) {
      logger.error('Oracle lease acquisition failed', { error: err.message, code: err.code });
      return false;
    }
    if (!owned) {
      logger.debug('Oracle lease held by another instance; skipping cycle', { leaseOwner });
      return false;
    }

    const lease = createLeaseGuard(acquireLease);
    try {
      await topUpQueue(lease);
    } catch (err) {
      logger.error('Oracle queue top-up failed', { error: err.message, code: err.code });
    }
    if (!lease.lost) {
      try {
        await processRequests(lease);
      } catch (err) {
        logger.error('Oracle request processing failed', { error: err.message, code: err.code });
      }
    }
    return true;
  };

  return { topUpQueue, processRequests, handleRandomRequested, acquireLease, runCycle, config };
};

/**
 * Starts the oracle polling loop. Cycles never overlap: the next one is
 * scheduled only after the previous one finishes.
 *
 * @param {object} [options]
 * @param {number} [options.pollIntervalMs] - Defaults to ORACLE_POLL_INTERVAL_MS or 5000.
 * @returns {{ stop: (opts?: {deadlineMs?: number}) => Promise<void> }}
 */
const startOracleWorker = (options = {}) => {
  const oracle = createOracle(options);
  const pollIntervalMs =
    Number(options.pollIntervalMs || process.env.ORACLE_POLL_INTERVAL_MS) ||
    DEFAULT_POLL_INTERVAL_MS;
  const shutdownDeadlineMs = Number(options.shutdownDeadlineMs) || DEFAULT_SHUTDOWN_DEADLINE_MS;

  let stopped = false;
  let timer = null;
  // The cycle currently in flight, so stop() can wait for it before the caller
  // closes the database or RPC connection (#1577).
  let inFlight = null;

  const loop = async () => {
    if (stopped) return;
    inFlight = oracle.runCycle();
    try {
      await inFlight;
    } finally {
      inFlight = null;
      if (!stopped) {
        timer = setTimeout(loop, pollIntervalMs);
      }
    }
  };

  logger.info('Starting RNG oracle worker', {
    oracle: oracle.config.keypair.publicKey(),
    rngContractId: oracle.config.rngContractId,
    games: Object.values(oracle.config.gameRegistry).map((game) => game.name),
    minQueue: oracle.config.minQueue,
    leaseOwner: oracle.config.leaseOwner,
    pollIntervalMs,
  });
  timer = setTimeout(loop, 0);

  return {
    /**
     * Stops scheduling new cycles and drains the one already running, so the
     * caller can close shared dependencies without pulling them out from under
     * an in-flight write. Bounded by `deadlineMs`: a cycle that will not finish
     * in time is abandoned and shutdown proceeds (#1577).
     *
     * @param {object} [opts]
     * @param {number} [opts.deadlineMs] - Max time to wait for the in-flight cycle.
     * @returns {Promise<void>}
     */
    async stop({ deadlineMs = shutdownDeadlineMs } = {}) {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!inFlight) return;

      const drained = inFlight.catch(() => {});
      let deadlineTimer;
      await Promise.race([
        drained,
        new Promise((resolve) => {
          deadlineTimer = setTimeout(resolve, deadlineMs);
        }),
      ]);
      clearTimeout(deadlineTimer);
    },
  };
};

module.exports = {
  startOracleWorker,
  createOracle,
  decodeRandomRequested,
  RNG_ERROR_ALREADY_FULFILLED,
  COIN_FLIP_ERROR_GAME_ALREADY_RESOLVED,
  OracleLeaseLostError,
};
