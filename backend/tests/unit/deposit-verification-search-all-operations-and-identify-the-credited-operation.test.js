jest.mock('../../src/config/stellar', () => ({
  server: { transactions: jest.fn(), operations: jest.fn() },
}));

const { server } = require('../../src/config/stellar');
const { verifyDepositPayment } = require('../../src/services/stellar.service');

const params = { txHash: 'a'.repeat(64), expectedSource: 'source', expectedVault: 'vault' };
const payment = {
  id: '9007199254740993',
  type: 'payment',
  from: params.expectedSource,
  to: params.expectedVault,
  asset_type: 'native',
  amount: '1.2500000',
};

const setFirstPage = (page) => {
  server.operations.mockReturnValue({
    forTransaction: jest.fn().mockReturnValue({ call: jest.fn().mockResolvedValue(page) }),
  });
};

beforeEach(() => {
  server.transactions.mockReturnValue({
    transaction: jest.fn().mockReturnValue({
      call: jest.fn().mockResolvedValue({ successful: true, ledger: 10 }),
    }),
  });
});

test('returns the operation ID of a payment on a later page', async () => {
  const end = jest.fn().mockResolvedValue({ records: [] });
  const next = jest.fn().mockResolvedValue({ records: [payment], next: end });
  setFirstPage({ records: [{ id: '9007199254740992', type: 'manage_data' }], next });

  await expect(verifyDepositPayment(params)).resolves.toMatchObject({
    operationId: payment.id,
    amount: payment.amount,
    txHash: params.txHash,
  });
  expect(next).toHaveBeenCalledTimes(1);
  expect(end).toHaveBeenCalledTimes(1);
});

test('rejects multiple matching payments across pages as ambiguous', async () => {
  setFirstPage({
    records: [payment],
    next: async () => ({ records: [{ ...payment, id: '9007199254740994' }] }),
  });

  await expect(verifyDepositPayment(params)).rejects.toMatchObject({
    statusCode: 400,
    code: 'AMBIGUOUS_PAYMENT_OP',
  });
});

test('rejects a cyclic Horizon page after one repeated cursor', async () => {
  const page = { records: [payment] };
  page.next = jest.fn().mockResolvedValue(page);
  setFirstPage(page);

  await expect(verifyDepositPayment(params)).rejects.toMatchObject({ statusCode: 502 });
  expect(page.next).toHaveBeenCalledTimes(1);
});

test('bounds advancing pagination by the transaction operation limit', async () => {
  const makePage = (id) => ({ records: [{ id: String(id), type: 'manage_data' }], next });
  const next = jest.fn(async () => makePage(next.mock.calls.length + 1));
  setFirstPage(makePage(1));

  await expect(verifyDepositPayment(params)).rejects.toMatchObject({ statusCode: 502 });
  expect(next).toHaveBeenCalledTimes(100);
});
