jest.mock('../../src/config/stellar', () => ({
  server: { transactions: jest.fn(), operations: jest.fn() },
}));

const { Keypair } = require('@stellar/stellar-sdk');
const { server } = require('../../src/config/stellar');
const { verifyDepositPayment } = require('../../src/services/stellar.service');

const account = (seed) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, seed)).publicKey();
const params = { txHash: 'a'.repeat(64), expectedSource: account(1), expectedVault: account(2) };
const expectedAsset = { code: 'USDc', issuer: account(3) };
const issuedPayment = {
  id: '9007199254740993',
  type: 'payment',
  to: params.expectedVault,
  from: params.expectedSource,
  asset_type: 'credit_alphanum4',
  asset_code: expectedAsset.code,
  asset_issuer: expectedAsset.issuer,
  amount: '20.0000000',
};

const setPayment = (operation) => {
  server.operations.mockReturnValue({
    forTransaction: jest.fn().mockReturnValue({
      call: jest.fn().mockResolvedValue({ records: [operation] }),
    }),
  });
};

beforeEach(() => {
  jest.clearAllMocks();
  server.transactions.mockReturnValue({
    transaction: jest
      .fn()
      .mockReturnValue({ call: jest.fn().mockResolvedValue({ successful: true }) }),
  });
});

test.each([
  ['different issuer', { asset_issuer: account(4) }],
  ['different case', { asset_code: 'USDC' }],
])('rejects a payment with a %s', async (_reason, changes) => {
  setPayment({ ...issuedPayment, ...changes });
  await expect(verifyDepositPayment({ ...params, expectedAsset })).rejects.toMatchObject({
    statusCode: 400,
    code: 'PAYMENT_OP_NOT_FOUND',
  });
});

test.each(['USDc', { code: 'USDc' }, { code: 'USDc', issuer: 'invalid' }])(
  'rejects issued asset identity without a valid issuer (%j)',
  async (asset) => {
    await expect(verifyDepositPayment({ ...params, expectedAsset: asset })).rejects.toMatchObject({
      statusCode: 400,
      code: 'INVALID_EXPECTED_ASSET',
    });
    expect(server.transactions).not.toHaveBeenCalled();
  }
);

test('returns the verified identity for an exact issued asset match', async () => {
  setPayment(issuedPayment);
  await expect(verifyDepositPayment({ ...params, expectedAsset })).resolves.toMatchObject({
    asset: expectedAsset,
    operationId: issuedPayment.id,
  });
});

test('accepts native XLM and rejects an issued asset named XLM for the same expectation', async () => {
  setPayment({
    ...issuedPayment,
    asset_type: 'native',
    asset_code: undefined,
    asset_issuer: undefined,
  });
  await expect(verifyDepositPayment(params)).resolves.toMatchObject({ asset: 'XLM' });

  setPayment({ ...issuedPayment, asset_code: 'XLM' });
  await expect(verifyDepositPayment(params)).rejects.toMatchObject({
    code: 'PAYMENT_OP_NOT_FOUND',
  });
});
