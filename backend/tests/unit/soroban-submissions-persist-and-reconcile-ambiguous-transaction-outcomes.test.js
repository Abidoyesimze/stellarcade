const { Account, Keypair, StrKey, xdr } = require('@stellar/stellar-sdk');
const db = require('../../src/config/database');
const { rpc } = require('../../src/config/stellar');

jest.mock('../../src/config/stellar', () => ({
  passphrase: jest.requireActual('@stellar/stellar-sdk').Networks.TESTNET,
  rpc: {
    getAccount: jest.fn(),
    prepareTransaction: jest.fn(),
    sendTransaction: jest.fn(),
    getTransaction: jest.fn(),
  },
}));

const signer = Keypair.random();
const contract = StrKey.encodeContract(Buffer.alloc(32, 2));
const journal = 'soroban_submission_journal';
const invoke = (...args) => require('../../src/services/soroban.service').invoke(...args);
const call = () =>
  invoke(contract, 'fulfill_random', [], signer, { timeoutMs: 20, pollIntervalMs: 5 });

beforeAll(() => db.migrate.latest());
afterAll(() => db.destroy());
beforeEach(async () => {
  await db(journal).del();
  jest.resetAllMocks();
  rpc.getAccount.mockImplementation(async () => new Account(signer.publicKey(), '9'));
  rpc.prepareTransaction.mockImplementation(async (tx) => tx);
});

test('recovers the original accepted transaction after the send response is lost and service reloads', async () => {
  let hash;
  rpc.sendTransaction.mockImplementationOnce(async (tx) => {
    hash = tx.hash().toString('hex');
    expect(await db(journal).first()).toMatchObject({ tx_hash: hash, status: 'unknown' });
    throw new Error('connection lost after acceptance');
  });
  await expect(call()).rejects.toMatchObject({
    code: 'SOROBAN_SUBMISSION_UNKNOWN',
    details: { txHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
  });
  rpc.getTransaction.mockResolvedValue({
    status: 'SUCCESS',
    ledger: 11,
    returnValue: xdr.ScVal.scvU32(42),
  });

  // Load a fresh instance while keeping only the external RPC and database shared.
  let restarted;
  jest.isolateModules(() => {
    jest.doMock('../../src/config/database', () => db);
    restarted = require('../../src/services/soroban.service');
  });
  jest.dontMock('../../src/config/database');
  await expect(restarted.invoke(contract, 'fulfill_random', [], signer)).resolves.toEqual({
    txHash: hash,
    ledger: 11,
    returnValue: 42,
  });
  expect(rpc.getTransaction).toHaveBeenCalledWith(hash);
  await expect(call()).resolves.toMatchObject({ txHash: hash, returnValue: 42 });
  expect(rpc.getAccount).toHaveBeenCalledTimes(1);
  expect(rpc.sendTransaction).toHaveBeenCalledTimes(1);
});

test('retries a definitive pre-execution rejection and a confirmed execution failure', async () => {
  rpc.sendTransaction
    .mockResolvedValueOnce({ status: 'ERROR' })
    .mockResolvedValue({ status: 'PENDING' });
  rpc.getTransaction
    .mockResolvedValueOnce({ status: 'FAILED' })
    .mockResolvedValueOnce({ status: 'SUCCESS', ledger: 12 });

  await expect(call()).rejects.toMatchObject({ code: 'TX_FAILED' });
  expect(await db(journal).first()).toMatchObject({ status: 'rejected' });
  await expect(call()).rejects.toMatchObject({ code: 'TX_FAILED' });
  expect(await db(journal).first()).toMatchObject({ status: 'failed' });
  rpc.getAccount.mockResolvedValueOnce(new Account(signer.publicKey(), '10'));
  await expect(call()).resolves.toMatchObject({ ledger: 12 });
  expect(rpc.sendTransaction).toHaveBeenCalledTimes(3);
});

test('never replaces a transaction on NOT_FOUND alone', async () => {
  rpc.sendTransaction.mockRejectedValueOnce(new Error('connection lost before acceptance'));
  rpc.getTransaction.mockResolvedValue({ status: 'NOT_FOUND' });
  await expect(call()).rejects.toMatchObject({ code: 'SOROBAN_SUBMISSION_UNKNOWN' });
  await expect(call()).rejects.toMatchObject({ code: 'TIMEOUT' });
  expect(await db(journal).first()).toMatchObject({ status: 'unknown' });
  expect(rpc.sendTransaction).toHaveBeenCalledTimes(1);
  expect(rpc.prepareTransaction).toHaveBeenCalledTimes(1);
});
