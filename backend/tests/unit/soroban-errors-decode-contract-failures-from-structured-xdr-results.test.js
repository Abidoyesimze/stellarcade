const { createHash } = require('node:crypto');
const { Account, Keypair, StrKey, nativeToScVal, xdr } = require('@stellar/stellar-sdk');
const db = require('../../src/config/database');
const { createOracle } = require('../../src/services/oracle.worker');
const {
  invoke,
  simulate,
  extractContractErrorCode,
} = require('../../src/services/soroban.service');
const { rpc } = require('../../src/config/stellar');

jest.mock('../../src/config/stellar', () => ({
  passphrase: jest.requireActual('@stellar/stellar-sdk').Networks.TESTNET,
  rpc: {
    simulateTransaction: jest.fn(),
    getAccount: jest.fn(),
    prepareTransaction: jest.fn(),
    sendTransaction: jest.fn(),
    getTransaction: jest.fn(),
  },
}));

const diagnostic = (error) =>
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: null,
      type: xdr.ContractEventType.diagnostic(),
      body: new xdr.ContractEventBody(
        0,
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol('error'), xdr.ScVal.scvError(error)],
          data: xdr.ScVal.scvVoid(),
        })
      ),
    }),
  });

test('decodes a simulation diagnostic and serialized and SDK-parsed transaction diagnostics', async () => {
  const event = diagnostic(xdr.ScError.sceContract(7));
  const encoded = event.toXDR('base64');
  rpc.simulateTransaction.mockResolvedValueOnce({ error: 'execution failed', events: [event] });
  const contract = StrKey.encodeContract(Buffer.alloc(32, 3));
  await expect(simulate(contract, 'fulfill_random')).rejects.toMatchObject({
    contractErrorCode: 7,
  });
  expect(extractContractErrorCode({ diagnosticEventsXdr: [encoded] })).toBe(7);
  expect(extractContractErrorCode({ diagnosticEventsXdr: [event] })).toBe(7);
});

test('distinguishes host failures and malformed XDR from a contract error', () => {
  const host = diagnostic(xdr.ScError.sceWasmVm(xdr.ScErrorCode.scecInvalidAction()));
  expect(extractContractErrorCode({ diagnosticEventsXdr: [host.toXDR('base64')] })).toBeNull();
  expect(extractContractErrorCode({ diagnosticEventsXdr: ['invalid XDR'] })).toBeNull();
  expect(extractContractErrorCode('HostError: Error(Contract, #8)')).toBe(8);
});

const contract = StrKey.encodeContract(Buffer.alloc(32, 3));
const game = StrKey.encodeContract(Buffer.alloc(32, 4));
const signer = Keypair.random();
const deploymentId = 'structured-errors';

beforeAll(() => db.migrate.latest());
afterAll(() => db.destroy());

beforeEach(() => {
  jest.resetAllMocks();
  rpc.getAccount.mockImplementation(async () => new Account(signer.publicKey(), '9'));
  rpc.prepareTransaction.mockImplementation(async (tx) => tx);
});

test('decodes a failed transaction with an operation result and serialized diagnostics', async () => {
  const op = xdr.OperationResult.opInner(
    xdr.OperationResultTr.invokeHostFunction(
      xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped()
    )
  );
  const result = new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString('10000'),
    result: xdr.TransactionResultResult.txFailed([op]),
    ext: new xdr.TransactionResultExt(0),
  });
  rpc.sendTransaction.mockResolvedValueOnce({ status: 'PENDING' });
  rpc.getTransaction.mockResolvedValueOnce({
    status: 'FAILED',
    resultXdr: result,
    diagnosticEventsXdr: [diagnostic(xdr.ScError.sceContract(8)).toXDR('base64')],
  });
  await expect(invoke(contract, 'failed', [], signer)).rejects.toMatchObject({
    code: 'TX_FAILED',
    contractErrorCode: 8,
  });
  expect(extractContractErrorCode({ resultXdr: result.toXDR('base64') })).toBeNull();
});

test.each([7, 8])('RPC code %i does not enter an oracle already-completed branch', async (code) => {
  const seed = Buffer.alloc(32, code);
  const commitment = createHash('sha256').update(seed).digest();
  await db('oracle_seeds').insert({
    deployment_id: deploymentId,
    commitment: commitment.toString('hex'),
    seed: seed.toString('hex'),
    status: 'committed',
  });
  const event = {
    inSuccessfulContractCall: true,
    topic: [
      xdr.ScVal.scvSymbol('random_requested'),
      nativeToScVal(BigInt(code), { type: 'u64' }),
      nativeToScVal(game, { type: 'address' }),
    ],
    value: nativeToScVal({ commitment, max: 2n }),
  };
  if (code === 8) {
    rpc.prepareTransaction.mockImplementationOnce(async (tx) => tx);
    rpc.sendTransaction.mockResolvedValueOnce({ status: 'PENDING' });
    rpc.getTransaction.mockResolvedValueOnce({ status: 'SUCCESS', ledger: 12 });
  }
  rpc.prepareTransaction.mockRejectedValueOnce(Object.assign(new Error('RPC failed'), { code }));
  const oracle = createOracle({
    db,
    deploymentId,
    secretKey: signer.secret(),
    rngContractId: contract,
    coinFlipContractId: game,
  });
  await expect(oracle.handleRandomRequested(event)).rejects.toMatchObject({
    contractErrorCode: null,
  });
  expect(
    await db('oracle_seeds')
      .where({ commitment: commitment.toString('hex') })
      .first()
  ).toMatchObject({ status: code === 7 ? 'bound' : 'revealed' });
});
