const { Account, Keypair, StrKey, Transaction, Networks } = require('@stellar/stellar-sdk');
const db = require('../../src/config/database');
const { invoke } = require('../../src/services/soroban.service');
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
const contract = StrKey.encodeContract(Buffer.alloc(32, 1));
const env = process.env.SOROBAN_MAX_ASSEMBLED_FEE_STROOPS;

beforeAll(() => db.migrate.latest());
afterAll(() => db.destroy());

afterEach(() => {
  if (env === undefined) delete process.env.SOROBAN_MAX_ASSEMBLED_FEE_STROOPS;
  else process.env.SOROBAN_MAX_ASSEMBLED_FEE_STROOPS = env;
  jest.restoreAllMocks();
  jest.resetAllMocks();
});

test.each([
  ['10000', '10001'],
  ['9007199254740992', '9007199254740993'],
])('rejects fee %s + 1 before signing or sending', async (cap, fee) => {
  process.env.SOROBAN_MAX_ASSEMBLED_FEE_STROOPS = cap;
  const sign = jest.spyOn(Transaction.prototype, 'sign');
  rpc.getAccount.mockResolvedValue(new Account(signer.publicKey(), '10'));
  rpc.prepareTransaction.mockResolvedValue({ fee, sign });
  await expect(invoke(contract, 'reject', [], signer)).rejects.toMatchObject({
    code: 'SOROBAN_FEE_CAP_EXCEEDED',
    details: { fee, maxFee: cap },
  });
  expect(sign).not.toHaveBeenCalled();
  expect(rpc.sendTransaction).not.toHaveBeenCalled();
});

test('signs and sends a transaction at the exact cap', async () => {
  process.env.SOROBAN_MAX_ASSEMBLED_FEE_STROOPS = '10000';
  rpc.getAccount.mockResolvedValue(new Account(signer.publicKey(), '10'));
  rpc.prepareTransaction.mockImplementation(async (tx) => tx);
  rpc.sendTransaction.mockResolvedValue({ status: 'PENDING' });
  rpc.getTransaction.mockResolvedValue({ status: 'SUCCESS', ledger: 20 });
  const result = await invoke(contract, 'boundary', [], signer);
  const [submitted] = rpc.sendTransaction.mock.calls[0];
  expect(submitted.signatures).toHaveLength(1);
  expect(result.txHash).toBe(
    new Transaction(submitted.toXDR(), Networks.TESTNET).hash().toString('hex')
  );
});

test('rejects fractional cap configuration before reading the account', async () => {
  process.env.SOROBAN_MAX_ASSEMBLED_FEE_STROOPS = '1.5';
  await expect(invoke(contract, 'invalid', [], signer)).rejects.toMatchObject({
    code: 'SOROBAN_FEE_CAP_INVALID',
  });
  expect(rpc.getAccount).not.toHaveBeenCalled();
});
