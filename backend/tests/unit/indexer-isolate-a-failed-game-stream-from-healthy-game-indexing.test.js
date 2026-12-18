/**
 * Regression tests for per-stream failure isolation in the indexer (#1722).
 * One game's RPC or data failure must not stop the other configured games
 * from being polled, the failing stream keeps its retry cursor, and the
 * cycle still reports the failure instead of swallowing it as success.
 */
const StellarSdk = require('@stellar/stellar-sdk');

const mockLogger = { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() };
jest.mock('../../src/utils/logger', () => mockLogger);

const db = require('../../src/config/database');
const { createIndexer } = require('../../src/services/indexer.worker');

const COIN_FLIP_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 2));
const DICE_ROLL_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 3));
const LINKED_PLAYER = StellarSdk.Keypair.random().publicKey();
const PLACE_TX = '1f'.repeat(32);
const RESOLVE_TX = '2e'.repeat(32);

const entry = (key, val) =>
  new StellarSdk.xdr.ScMapEntry({ key: StellarSdk.xdr.ScVal.scvSymbol(key), val });

const topics = (name, gameId, player) => [
  StellarSdk.xdr.ScVal.scvSymbol(name),
  StellarSdk.nativeToScVal(BigInt(gameId), { type: 'u64' }),
  new StellarSdk.Address(player).toScVal(),
];

const betPlaced = ({ id, gameId, player, side = 0, wager = 25_000_000n }) => ({
  id,
  txHash: PLACE_TX,
  ledger: 500,
  ledgerClosedAt: '2026-10-01T12:00:00Z',
  inSuccessfulContractCall: true,
  topic: topics('bet_placed', gameId, player),
  value: StellarSdk.xdr.ScVal.scvMap([
    entry('side', StellarSdk.nativeToScVal(side, { type: 'u32' })),
    entry('wager', StellarSdk.nativeToScVal(wager, { type: 'i128' })),
  ]),
});

const betResolved = ({ id, gameId, player, won = true, payout = 49_000_000n }) => ({
  id,
  txHash: RESOLVE_TX,
  ledger: 502,
  ledgerClosedAt: '2026-10-01T12:00:10Z',
  inSuccessfulContractCall: true,
  topic: topics('bet_resolved', gameId, player),
  value: StellarSdk.xdr.ScVal.scvMap([
    entry('payout', StellarSdk.nativeToScVal(payout, { type: 'i128' })),
    entry('won', StellarSdk.xdr.ScVal.scvBool(won)),
  ]),
});

const rollPlaced = ({ id, gameId, player, prediction = 3, wager = 10_000_000n }) => ({
  id,
  txHash: PLACE_TX,
  ledger: 500,
  ledgerClosedAt: '2026-10-01T12:00:00Z',
  inSuccessfulContractCall: true,
  topic: topics('roll_placed', gameId, player),
  value: StellarSdk.xdr.ScVal.scvMap([
    entry('prediction', StellarSdk.nativeToScVal(prediction, { type: 'u32' })),
    entry('wager', StellarSdk.nativeToScVal(wager, { type: 'i128' })),
  ]),
});

const rollResolved = ({ id, gameId, player, result = 3, won = true, payout = 19_000_000n }) => ({
  id,
  txHash: RESOLVE_TX,
  ledger: 502,
  ledgerClosedAt: '2026-10-01T12:00:10Z',
  inSuccessfulContractCall: true,
  topic: topics('roll_resolved', gameId, player),
  value: StellarSdk.xdr.ScVal.scvMap([
    entry('result', StellarSdk.nativeToScVal(result, { type: 'u32' })),
    entry('won', StellarSdk.xdr.ScVal.scvBool(won)),
    entry('payout', StellarSdk.nativeToScVal(payout, { type: 'i128' })),
  ]),
});

/** A stub that serves a separate page queue per contract id. */
const makeMultiSoroban = (pagesByContract = {}) => ({
  simulate: jest.fn(),
  getLatestLedger: jest.fn(async () => 400),
  getEvents: jest.fn(async (query) => {
    const queue = pagesByContract[query.contractIds[0]] || [];
    return queue.shift() || { events: [], cursor: null };
  }),
});

const makeMultiIndexer = (soroban) =>
  createIndexer({
    db,
    soroban,
    contractId: COIN_FLIP_ID,
    diceRollContractId: DICE_ROLL_ID,
  });

const gameRow = (gameId) =>
  db('games').where({ contract_id: COIN_FLIP_ID, chain_game_id: gameId }).first();

const diceRow = (gameId) =>
  db('games').where({ contract_id: DICE_ROLL_ID, chain_game_id: gameId }).first();

const cursorRow = (name) => db('worker_cursors').where({ name }).first();

const questProgress = async (userId, slug) => {
  const row = await db('user_quests')
    .join('quests', 'user_quests.quest_id', 'quests.id')
    .where({ 'user_quests.user_id': userId, 'quests.quest_id': slug })
    .first('user_quests.progress');
  return row ? row.progress : 0;
};

let linkedUserId;

beforeAll(async () => {
  await db.migrate.latest();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await db('user_quests').del();
  await db('games').del();
  await db('users').del();
  await db('worker_cursors').del();
  [linkedUserId] = (
    await db('users').insert({ wallet_address: LINKED_PLAYER }).returning('id')
  ).map((r) => (typeof r === 'object' ? r.id : r));
});

afterAll(async () => {
  await db.destroy();
});

describe('indexer worker — stream isolation (#1722)', () => {
  test('a coin-flip RPC failure does not stop dice-roll indexing, and is still reported', async () => {
    const soroban = {
      simulate: jest.fn(),
      getLatestLedger: jest.fn(async () => 400),
      getEvents: jest.fn(async (query) => {
        if (query.contractIds[0] === COIN_FLIP_ID) {
          throw new Error('soroban rpc unavailable');
        }
        return {
          events: [
            rollPlaced({ id: 'd1', gameId: 41, player: LINKED_PLAYER, prediction: 3 }),
            rollResolved({ id: 'd2', gameId: 41, player: LINKED_PLAYER, result: 3, won: true }),
          ],
          cursor: 'd2',
        };
      }),
    };

    await expect(makeMultiIndexer(soroban).processEvents()).rejects.toThrow(
      'soroban rpc unavailable'
    );

    // The healthy stream committed its game write, quest credit and cursor.
    expect(await diceRow('41')).toMatchObject({ status: 'resolved', result: 'win' });
    expect(await cursorRow('indexer:dice-roll')).toMatchObject({ cursor: 'd2' });
    expect(await questProgress(linkedUserId, 'play-5-games')).toBe(1);
    expect(await questProgress(linkedUserId, 'win-3-games')).toBe(1);

    // The failure was reported per stream, not swallowed.
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Indexer stream failed; continuing with remaining games',
      expect.objectContaining({ gameType: 'coin-flip', contractId: COIN_FLIP_ID })
    );
  });

  test('a malformed coin-flip event keeps its retry cursor while dice-roll commits, then recovers', async () => {
    const badEvent = betPlaced({ id: 'c-bad', gameId: 30, player: LINKED_PLAYER });
    badEvent.txHash = 'not-a-transaction-hash';

    const soroban = makeMultiSoroban({
      [COIN_FLIP_ID]: [
        // First cycle: the malformed event fails inside its transaction.
        { events: [badEvent], cursor: 'c-bad' },
        // Second cycle: the stream recovers with the real events.
        {
          events: [
            betPlaced({ id: 'c1', gameId: 31, player: LINKED_PLAYER }),
            betResolved({ id: 'c2', gameId: 31, player: LINKED_PLAYER, won: true }),
          ],
          cursor: 'c2',
        },
      ],
      [DICE_ROLL_ID]: [
        {
          events: [
            rollPlaced({ id: 'd1', gameId: 41, player: LINKED_PLAYER, prediction: 3 }),
            rollResolved({ id: 'd2', gameId: 41, player: LINKED_PLAYER, result: 3, won: true }),
          ],
          cursor: 'd2',
        },
        { events: [], cursor: 'd2' },
      ],
    });
    const indexer = makeMultiIndexer(soroban);

    // The coin-flip stream fails; the dice-roll stream still commits.
    await expect(indexer.processEvents()).rejects.toThrow('invalid transaction hash');
    expect(await diceRow('41')).toMatchObject({ status: 'resolved', result: 'win' });
    expect(await cursorRow('indexer:dice-roll')).toMatchObject({ cursor: 'd2' });
    expect(await questProgress(linkedUserId, 'play-5-games')).toBe(1);

    // The failed stream kept its cursor: nothing was written for the bad
    // event and the coin-flip cursor never advanced.
    expect(await gameRow('30')).toBeUndefined();
    expect(await cursorRow('indexer')).toBeUndefined();

    // Next cycle the coin-flip stream recovers and processes its backlog.
    await indexer.processEvents();
    expect(await gameRow('31')).toMatchObject({ status: 'resolved', result: 'win' });
    expect(await cursorRow('indexer')).toMatchObject({ cursor: 'c2' });
    expect(await questProgress(linkedUserId, 'play-5-games')).toBe(2);
    expect(await questProgress(linkedUserId, 'win-3-games')).toBe(2);

    // The dice-roll stream was not re-credited by the recovery cycle.
    expect(
      await db('games').where({ contract_id: DICE_ROLL_ID }).count('* as n').first()
    ).toMatchObject({ n: 1 });
    expect(await questProgress(linkedUserId, 'play-5-games')).toBe(2);
  });

  test('failures on every stream are aggregated into one reported error', async () => {
    const soroban = {
      simulate: jest.fn(),
      getLatestLedger: jest.fn(async () => 400),
      getEvents: jest.fn(async () => {
        throw new Error('soroban rpc unavailable');
      }),
    };

    await expect(makeMultiIndexer(soroban).processEvents()).rejects.toMatchObject({
      code: 'INDEXER_STREAM_FAILURE',
      failures: expect.arrayContaining([
        expect.objectContaining({ gameType: 'coin-flip' }),
        expect.objectContaining({ gameType: 'dice-roll' }),
      ]),
    });
  });
});
