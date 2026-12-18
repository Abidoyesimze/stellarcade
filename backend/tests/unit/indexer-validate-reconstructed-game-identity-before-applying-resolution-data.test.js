/**
 * Regression tests for validating reconstructed game identity before
 * applying resolution data (#1724). When a BetResolved/RollResolved event
 * arrives for a game the indexer never saw placed, the worker rebuilds the
 * placement from the contract snapshot — but only after checking that the
 * snapshot is a real game for the same player with a schema-valid side and
 * a nonnegative wager. Malformed snapshots must leave no game row, no quest
 * credit and no cursor advance.
 */
const StellarSdk = require('@stellar/stellar-sdk');

const mockLogger = { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() };
jest.mock('../../src/utils/logger', () => mockLogger);

const db = require('../../src/config/database');
const { createIndexer } = require('../../src/services/indexer.worker');

const COIN_FLIP_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 2));
const DICE_ROLL_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 3));
const LINKED_PLAYER = StellarSdk.Keypair.random().publicKey();
const OTHER_PLAYER = StellarSdk.Keypair.random().publicKey();
const RESOLVE_TX = '2e'.repeat(32);

const entry = (key, val) =>
  new StellarSdk.xdr.ScMapEntry({ key: StellarSdk.xdr.ScVal.scvSymbol(key), val });

const topics = (name, gameId, player) => [
  StellarSdk.xdr.ScVal.scvSymbol(name),
  StellarSdk.nativeToScVal(BigInt(gameId), { type: 'u64' }),
  new StellarSdk.Address(player).toScVal(),
];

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

const validCoinFlipSnapshot = (overrides = {}) => ({
  player: LINKED_PLAYER,
  side: 0,
  wager: 10_000_000n,
  resolved: true,
  won: true,
  payout: 19_000_000n,
  placed_at_ledger: 400,
  refunded: false,
  ...overrides,
});

const makeSoroban = ({ snapshot, events }) => ({
  simulate: jest.fn(async () => snapshot),
  getLatestLedger: jest.fn(async () => 400),
  getEvents: jest.fn(async () => ({ events, cursor: events[events.length - 1]?.id || null })),
});

const coinFlipIndexer = (soroban) => createIndexer({ db, soroban, contractId: COIN_FLIP_ID });

const diceIndexer = (soroban) => createIndexer({ db, soroban, diceRollContractId: DICE_ROLL_ID });

const expectCleanRejection = async (promise) => {
  await expect(promise).rejects.toMatchObject({ code: 'INDEXER_INVALID_SNAPSHOT' });
  expect(await db('games').count('* as n').first()).toMatchObject({ n: 0 });
  expect(await db('user_quests').count('* as n').first()).toMatchObject({ n: 0 });
  expect(await db('worker_cursors').where({ name: 'indexer' }).first()).toBeUndefined();
  expect(await db('worker_cursors').where({ name: 'indexer:dice-roll' }).first()).toBeUndefined();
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

describe('indexer worker — reconstructed snapshot validation (#1724)', () => {
  test.each([
    ['a null snapshot', null],
    ['a snapshot for a different player', validCoinFlipSnapshot({ player: OTHER_PLAYER })],
    ['a snapshot with no wager', validCoinFlipSnapshot({ wager: undefined })],
    ['a snapshot with a negative wager', validCoinFlipSnapshot({ wager: -1n })],
    ['a snapshot with an out-of-range side', validCoinFlipSnapshot({ side: 7 })],
    ['a snapshot with a fractional side', validCoinFlipSnapshot({ side: 0.5 })],
  ])('rejects %s without writing a game, quest or cursor', async (_label, snapshot) => {
    const soroban = makeSoroban({
      snapshot,
      events: [betResolved({ id: 'e1', gameId: 55, player: LINKED_PLAYER })],
    });

    await expectCleanRejection(coinFlipIndexer(soroban).processEvents());
    expect(soroban.simulate).toHaveBeenCalledWith(COIN_FLIP_ID, 'get_game', expect.any(Array));
  });

  test('rejects a dice-roll snapshot with an out-of-range prediction', async () => {
    const soroban = makeSoroban({
      snapshot: {
        player: LINKED_PLAYER,
        prediction: 9,
        wager: 5_000_000n,
        resolved: true,
        won: false,
        result: 2,
        payout: 0n,
      },
      events: [rollResolved({ id: 'd1', gameId: 56, player: LINKED_PLAYER })],
    });

    await expectCleanRejection(diceIndexer(soroban).processEvents());
    expect(soroban.simulate).toHaveBeenCalledWith(DICE_ROLL_ID, 'get_roll', expect.any(Array));
  });

  test('a valid historical placement is reconstructed and credited exactly once', async () => {
    const soroban = makeSoroban({
      snapshot: validCoinFlipSnapshot(),
      events: [betResolved({ id: 'e1', gameId: 57, player: LINKED_PLAYER, won: true })],
    });
    const indexer = coinFlipIndexer(soroban);

    await indexer.processEvents();

    const row = await db('games').where({ contract_id: COIN_FLIP_ID, chain_game_id: '57' }).first();
    expect(row).toMatchObject({
      status: 'resolved',
      result: 'win',
      side: 'heads',
      player_address: LINKED_PLAYER,
      user_id: linkedUserId,
      tx_hash: null,
      resolve_tx_hash: RESOLVE_TX,
    });
    expect(Number(row.bet_amount)).toBe(1);
    expect(await db('worker_cursors').where({ name: 'indexer' }).first()).toMatchObject({
      cursor: 'e1',
    });

    const questProgress = async (slug) => {
      const q = await db('user_quests')
        .join('quests', 'user_quests.quest_id', 'quests.id')
        .where({ 'user_quests.user_id': linkedUserId, 'quests.quest_id': slug })
        .first('user_quests.progress');
      return q ? q.progress : 0;
    };
    expect(await questProgress('play-5-games')).toBe(1);
    expect(await questProgress('win-3-games')).toBe(1);

    // Replaying the same resolution does not double-credit the quest.
    await db('worker_cursors').del();
    const replay = makeSoroban({
      snapshot: validCoinFlipSnapshot(),
      events: [betResolved({ id: 'e1', gameId: 57, player: LINKED_PLAYER, won: true })],
    });
    await coinFlipIndexer(replay).processEvents();
    expect(await db('games').count('* as n').first()).toMatchObject({ n: 1 });
    expect(await questProgress('play-5-games')).toBe(1);
    expect(await questProgress('win-3-games')).toBe(1);
  });
});
