const { createHash } = require('node:crypto');
const StellarSdk = require('@stellar/stellar-sdk');
const logger = require('../utils/logger');
const { rpc, passphrase } = require('../config/stellar');
const { STELLAR_ERRORS } = require('./stellar.service');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Custom error for Soroban RPC operations with contract error code support.
 */
class SorobanRpcError extends Error {
  constructor(
    message,
    { code = STELLAR_ERRORS.TX_FAILED, contractErrorCode = null, details = null } = {}
  ) {
    super(message);
    this.name = 'SorobanRpcError';
    this.code = code;
    this.contractErrorCode = contractErrorCode;
    this.details = details;
  }
}

const { xdr } = StellarSdk;

const readXdr = (type, value) => {
  if (value instanceof type) return value;
  if (typeof value !== 'string') return null;
  try {
    return type.fromXDR(value, 'base64');
  } catch {
    return null;
  }
};

const scErrorCode = (value) => {
  if (value?.switch().name !== 'scvError') return null;
  const error = value.error();
  return error.switch().name === 'sceContract' ? error.contractCode() : null;
};

const legacyErrorCode = (value) => {
  const message = typeof value === 'string' ? value : value?.message;
  if (typeof message !== 'string') return null;
  const match =
    message.match(/^(?:HostError:\s*)?Error\(Contract,\s*#(\d+)\)(?:\s|$)/i) ||
    message.match(/^ContractError\((\d+)\)(?:\s|$)/i);
  const code = match ? Number(match[1]) : value?.contractCode;
  return Number.isInteger(code) && code >= 0 && code <= 0xffffffff ? code : null;
};

const extractContractErrorCode = (failure) => {
  if (!failure) return null;
  // TransactionResult records the operation's host failure only. Contract
  // discriminants are carried by the RPC's diagnostic SCError events.
  const diagnostics = failure.diagnosticEventsXdr ?? failure.diagnosticEvents ?? failure.events;
  if (Array.isArray(diagnostics)) {
    for (const item of diagnostics) {
      const diagnostic = readXdr(xdr.DiagnosticEvent, item);
      if (!diagnostic || diagnostic.inSuccessfulContractCall()) continue;
      const event = diagnostic.event();
      const topics = event?.body().v0().topics();
      if (topics?.[0]?.switch().name !== 'scvSymbol' || String(topics[0].sym()) !== 'error') {
        continue;
      }
      const code = scErrorCode(topics[1]);
      if (code !== null) return code;
    }
  }

  const result = failure.result?.retval ?? failure.returnValue ?? failure.error ?? failure;
  const scVal = readXdr(xdr.ScVal, result);
  if (scVal) return scErrorCode(scVal);
  return legacyErrorCode(failure.error ?? failure.resultXdr ?? failure);
};

const feeCap = () => {
  // Total fee including inclusion and Soroban resources, in stroops (1 XLM by default).
  const configured = process.env.SOROBAN_MAX_ASSEMBLED_FEE_STROOPS ?? '10000000';
  if (!/^[1-9]\d*$/.test(configured)) {
    throw new SorobanRpcError('Invalid SOROBAN_MAX_ASSEMBLED_FEE_STROOPS', {
      code: 'SOROBAN_FEE_CAP_INVALID',
    });
  }
  return BigInt(configured);
};

const enforceFeeCap = (fee, cap) => {
  if (!/^[0-9]+$/.test(fee) || (typeof fee === 'number' && !Number.isSafeInteger(fee))) {
    throw new SorobanRpcError('Invalid assembled Soroban transaction fee', {
      code: 'SOROBAN_ASSEMBLED_FEE_INVALID',
    });
  }
  if (BigInt(fee) > cap) {
    throw new SorobanRpcError('Assembled Soroban transaction fee exceeds the configured ceiling', {
      code: 'SOROBAN_FEE_CAP_EXCEEDED',
      details: { fee: String(fee), maxFee: String(cap) },
    });
  }
};

const JOURNAL = 'soroban_submission_journal';
const JOURNAL_CAPACITY = 10000;
const TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1000;

const claimSubmission = (db, entry) =>
  db.transaction(async (trx) => {
    // Serialize admission and cleanup even when different operations compete.
    await trx('soroban_submission_guard').where({ id: 1 }).update({ id: 1 });
    await trx(JOURNAL)
      .whereNot('status', 'unknown')
      .where('updated_ms', '<', Date.now() - TERMINAL_RETENTION_MS)
      .del();
    const existing = await trx(JOURNAL).where({ operation_id: entry.operation_id }).first();
    if (existing && !['rejected', 'failed'].includes(existing.status)) {
      return { entry: existing, claimed: false };
    }
    if (existing) {
      // A definitive rejection or on-chain failure may be retried on a new call.
      await trx(JOURNAL).where({ operation_id: entry.operation_id }).update(entry);
    } else {
      const [{ count }] = await trx(JOURNAL).count({ count: '*' });
      if (Number(count) >= JOURNAL_CAPACITY) {
        throw new SorobanRpcError('Soroban submission journal is full', {
          code: 'SOROBAN_JOURNAL_FULL',
        });
      }
      await trx(JOURNAL).insert(entry);
    }
    return { entry, claimed: true };
  });

const submissionResult = (entry) => ({
  txHash: entry.tx_hash,
  returnValue: entry.return_value_xdr
    ? StellarSdk.scValToNative(xdr.ScVal.fromXDR(entry.return_value_xdr, 'base64'))
    : null,
  ledger: entry.ledger,
});

const completeSubmission = (db, entry, status, data = {}) =>
  db(JOURNAL)
    .where({ operation_id: entry.operation_id, tx_hash: entry.tx_hash, status: 'unknown' })
    .update({ status, updated_ms: Date.now(), ...data });

/**
 * Simulate a read-only contract method invocation.
 *
 * @param {string} contractId - StrKey encoded contract address (e.g. C...)
 * @param {string} method - Method name to invoke
 * @param {Array<import('@stellar/stellar-sdk').xdr.ScVal>} args - ScVal arguments
 * @returns {Promise<any>} - Decoded native JavaScript value
 */
const simulate = async (contractId, method, args = []) => {
  try {
    const contract = new StellarSdk.Contract(contractId);
    const callOp = contract.call(method, ...args);

    // Build a dummy transaction for simulation
    const dummySource = new StellarSdk.Account(
      'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      '0'
    );
    const tx = new StellarSdk.TransactionBuilder(dummySource, {
      fee: '100',
      networkPassphrase: passphrase,
    })
      .addOperation(callOp)
      .setTimeout(30)
      .build();

    const simResponse = await rpc.simulateTransaction(tx);

    if (StellarSdk.rpc.Api.isSimulationError(simResponse) || simResponse.error) {
      const contractErrorCode = extractContractErrorCode(simResponse);
      throw new SorobanRpcError(
        `Simulation failed: ${simResponse.error?.message || simResponse.error || 'Unknown simulation error'}`,
        {
          code: STELLAR_ERRORS.TX_FAILED,
          contractErrorCode,
          details: simResponse.error,
        }
      );
    }

    if (simResponse.result && simResponse.result.retval) {
      return StellarSdk.scValToNative(simResponse.result.retval);
    }

    return null;
  } catch (err) {
    if (err instanceof SorobanRpcError) {
      throw err;
    }
    const contractErrorCode = extractContractErrorCode(err);
    logger.error('Soroban simulate call failed:', err.message);
    throw new SorobanRpcError(`Soroban simulation failed: ${err.message}`, {
      code: STELLAR_ERRORS.NETWORK_ERROR,
      contractErrorCode,
      details: err,
    });
  }
};

/**
 * Submit a signed contract invocation and poll until completion.
 *
 * @param {string} contractId - StrKey encoded contract address
 * @param {string} method - Method name to invoke
 * @param {Array<import('@stellar/stellar-sdk').xdr.ScVal>} args - ScVal arguments
 * @param {import('@stellar/stellar-sdk').Keypair} signer - Signer keypair
 * @param {object} [opts] - Options
 * @param {number} [opts.timeoutMs=45000] - Polling timeout in milliseconds
 * @param {number} [opts.pollIntervalMs=1000] - Polling interval
 * @param {string} [opts.operationId] - Stable caller identity for distinct intents with
 * identical arguments. Repeat the same identity when retrying an intent.
 * @returns {Promise<{ txHash: string, returnValue: any, ledger: number }>}
 */
const invoke = async (contractId, method, args = [], signer, opts = {}) => {
  const timeoutMs = opts.timeoutMs || 45000;
  const pollIntervalMs = opts.pollIntervalMs || 1000;

  let entry;
  try {
    const db = require('../config/database');
    const operationId = createHash('sha256')
      .update(
        JSON.stringify([
          passphrase,
          signer.publicKey(),
          contractId,
          method,
          args.map((arg) => arg.toXDR('base64')),
          opts.operationId ?? null,
        ])
      )
      .digest('hex');
    const existing = await db(JOURNAL)
      .where({ operation_id: operationId })
      .where((query) =>
        query
          .where('status', 'unknown')
          .orWhere('updated_ms', '>=', Date.now() - TERMINAL_RETENTION_MS)
      )
      .first();
    if (existing?.status === 'confirmed') return submissionResult(existing);
    if (existing?.status === 'unknown') {
      entry = existing;
    } else {
      const cap = feeCap();
      const account = await rpc.getAccount(signer.publicKey());
      const callOp = new StellarSdk.Contract(contractId).call(method, ...args);
      const tx = new StellarSdk.TransactionBuilder(account, {
        fee: '10000',
        networkPassphrase: passphrase,
      })
        .addOperation(callOp)
        .setTimeout(300)
        .build();

      const prepared = await rpc.prepareTransaction(tx);
      enforceFeeCap(prepared.fee, cap);
      prepared.sign(signer);
      const claim = await claimSubmission(db, {
        operation_id: operationId,
        tx_hash: prepared.hash().toString('hex'),
        status: 'unknown',
        updated_ms: Date.now(),
        ledger: null,
        return_value_xdr: null,
        contract_error_code: null,
      });
      entry = claim.entry;
      if (entry.status === 'confirmed') return submissionResult(entry);
      if (claim.claimed) {
        const response = await rpc.sendTransaction(prepared);
        if (response.status === 'ERROR') {
          const contractErrorCode = extractContractErrorCode(response);
          await completeSubmission(db, entry, 'rejected', {
            contract_error_code: contractErrorCode,
          });
          throw new SorobanRpcError('Soroban transaction rejected before execution', {
            code: STELLAR_ERRORS.TX_FAILED,
            contractErrorCode,
            details: { txHash: entry.tx_hash },
          });
        }
      }
    }

    const txHash = entry.tx_hash;
    const deadline = Date.now() + timeoutMs;
    do {
      const txStatus = await rpc.getTransaction(txHash);
      if (txStatus.status === 'SUCCESS') {
        const data = {
          ledger: txStatus.ledger,
          return_value_xdr: txStatus.returnValue?.toXDR('base64') ?? null,
        };
        await completeSubmission(db, entry, 'confirmed', data);
        return submissionResult({ ...entry, ...data });
      }

      if (txStatus.status === 'FAILED') {
        const contractErrorCode = extractContractErrorCode(txStatus);
        await completeSubmission(db, entry, 'failed', { contract_error_code: contractErrorCode });
        throw new SorobanRpcError('Soroban transaction execution failed on-chain', {
          code: STELLAR_ERRORS.TX_FAILED,
          contractErrorCode,
          details: { txHash },
        });
      }

      // NOT_FOUND alone cannot prove non-acceptance. Keep the original hash
      // for reconciliation until a definitive result is available.
      if (Date.now() < deadline) await sleep(Math.min(pollIntervalMs, deadline - Date.now()));
    } while (Date.now() < deadline);

    throw new SorobanRpcError(`Soroban transaction polling timed out after ${timeoutMs}ms`, {
      code: STELLAR_ERRORS.TIMEOUT,
      details: { txHash },
    });
  } catch (err) {
    if (err instanceof SorobanRpcError) throw err;
    if (entry) {
      throw new SorobanRpcError('Soroban transaction outcome is unknown', {
        code: 'SOROBAN_SUBMISSION_UNKNOWN',
        details: { txHash: entry.tx_hash },
      });
    }
    const contractErrorCode = extractContractErrorCode(err);
    logger.error('Soroban invocation failed before submission', { method });
    throw new SorobanRpcError('Soroban invocation failed before submission', {
      code: STELLAR_ERRORS.NETWORK_ERROR,
      contractErrorCode,
    });
  }
};

/**
 * Query contract events.
 *
 * @param {object} params - Event query parameters
 * @param {string[]} [params.contractIds] - Contract IDs to filter
 * @param {string[][]} [params.topics] - Topic filters
 * @param {number} [params.startLedger] - Starting ledger
 * @param {string} [params.cursor] - Paging cursor
 * @param {number} [params.limit] - Limit
 * @returns {Promise<{ events: object[], cursor: string }>}
 */
const getEvents = async (params = {}) => {
  try {
    // rpc.Server#getEvents (stellar-sdk v14) takes contract/topic filters
    // inside a `filters` array, and rejects startLedger alongside a cursor.
    const filter = { type: 'contract' };
    if (params.contractIds) filter.contractIds = params.contractIds;
    if (params.topics) filter.topics = params.topics;
    const request = { filters: [filter] };
    if (params.startLedger && !params.cursor) request.startLedger = params.startLedger;
    if (params.cursor) request.cursor = params.cursor;
    if (params.limit) request.limit = params.limit;

    const res = await rpc.getEvents(request);
    return {
      events: res.events || [],
      latestLedger: res.latestLedger,
      cursor:
        res.cursor ||
        (res.events && res.events.length > 0
          ? res.events[res.events.length - 1].pagingToken
          : null),
    };
  } catch (err) {
    logger.error('Soroban getEvents failed:', err.message);
    throw new SorobanRpcError(`Failed to fetch Soroban events: ${err.message}`, {
      code: STELLAR_ERRORS.NETWORK_ERROR,
      details: err,
    });
  }
};

/**
 * Fetch the sequence number of the latest ledger known to the RPC server.
 *
 * @returns {Promise<number>}
 */
const getLatestLedger = async () => {
  try {
    const res = await rpc.getLatestLedger();
    return res.sequence;
  } catch (err) {
    logger.error('Soroban getLatestLedger failed:', err.message);
    throw new SorobanRpcError(`Failed to fetch latest ledger: ${err.message}`, {
      code: STELLAR_ERRORS.NETWORK_ERROR,
      details: err,
    });
  }
};

module.exports = {
  simulate,
  getLatestLedger,
  invoke,
  getEvents,
  SorobanRpcError,
  extractContractErrorCode,
};
