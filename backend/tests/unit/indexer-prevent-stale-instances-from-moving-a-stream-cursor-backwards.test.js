const { Address, Keypair, StrKey, nativeToScVal } = require('@stellar/stellar-sdk');
const db = require('../../src/config/database');
const QuestModel = require('../../src/models/Quest.model');
const { createIndexer } = require('../../src/services/indexer.worker');

const contractId = StrKey.encodeContract(Buffer.alloc(32, 3));
const player = Keypair.random().publicKey();
const event = (name, id, data) => ({
  id,
  topic: [
    nativeToScVal(name, { type: 'symbol' }),
    nativeToScVal(1n, { type: 'u64' }),
    new Address(player).toScVal(),
  ],
  value: nativeToScVal(data),
  txHash: '12'.repeat(32),
  ledger: 25,
});

const worker = (getEvents, options) =>
  createIndexer({ db, contractId, startLedger: 20, soroban: { getEvents }, ...options });
const cursor = () => db('worker_cursors').where({ name: 'indexer' }).first();

beforeAll(() => db.migrate.latest());
afterAll(() => db.destroy());
beforeEach(async () => {
  await db('user_quests').del();
  await db('games').del();
  await db('users').del();
  await db('worker_cursors').del();
});
afterEach(() => jest.restoreAllMocks());

test('an older empty page cannot replace progress committed while its RPC was in flight', async () => {
  let release;
  const page = new Promise((resolve) => {
    release = resolve;
  });
  let requestStarted;
  const started = new Promise((resolve) => {
    requestStarted = resolve;
  });
  await db('worker_cursors').insert({ name: 'indexer', cursor: 'base' });
  const stale = worker((query) => {
    requestStarted(query.cursor);
    return page;
  }).processEvents();

  await expect(started).resolves.toBe('base');
  await worker(async () => ({ events: [], cursor: 'a-newer' })).processEvents();
  release({ events: [], cursor: 'z-older' });
  await stale;
  expect(await cursor()).toMatchObject({ cursor: 'a-newer' });
});

test('rolls back quest credit and progress together, then a different instance credits exactly once', async () => {
  await db('users').insert({ wallet_address: player });
  const placed = event('bet_placed', 'placed', { side: 0, wager: 100n });
  const resolved = event('bet_resolved', 'resolved', { won: true, payout: 200n });
  await worker(async () => ({ events: [placed], cursor: placed.id })).processEvents();

  const record = QuestModel.recordProgress.bind(QuestModel);
  const failure = jest
    .spyOn(QuestModel, 'recordProgress')
    .mockImplementationOnce(async (...args) => {
      await record(...args);
      throw new Error('worker crashed after quest write');
    });
  await expect(
    worker(async () => ({ events: [resolved], cursor: resolved.id })).processEvents()
  ).rejects.toThrow('worker crashed after quest write');
  expect(await cursor()).toMatchObject({ cursor: placed.id });
  expect(await db('user_quests')).toHaveLength(0);
  failure.mockRestore();

  // Hold one instance on the old RPC page until a second instance commits.
  let release;
  const page = new Promise((resolve) => {
    release = resolve;
  });
  let start;
  const started = new Promise((resolve) => {
    start = resolve;
  });
  const stale = worker(() => {
    start();
    return page;
  }).processEvents();
  await started;
  await worker(async () => ({ events: [resolved], cursor: 'new-page' })).processEvents();
  release({ events: [resolved], cursor: 'old-page' });
  await expect(stale).resolves.toBe(0);
  expect(await cursor()).toMatchObject({ cursor: 'new-page' });
  expect((await db('user_quests').orderBy('quest_id')).map((row) => row.progress)).toEqual([1, 1]);
});
