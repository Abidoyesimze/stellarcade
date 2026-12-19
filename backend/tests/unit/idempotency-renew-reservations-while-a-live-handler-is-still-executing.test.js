jest.mock('../../src/config/redis', () => ({
  client: { set: jest.fn(), get: jest.fn(), eval: jest.fn() },
}));
jest.mock('../../src/services/audit.service', () => ({
  normalizeValue: (value) => value,
  redactSensitive: (value) => value,
  log: jest.fn(),
}));
jest.mock('../../src/utils/logger', () => ({ error: jest.fn(), info: jest.fn() }));

const { EventEmitter } = require('events');
const { client } = require('../../src/config/redis');
const idempotency = require('../../src/middleware/idempotency.middleware');

const req = { header: () => 'key', method: 'POST', path: '/mutation' };
const response = () =>
  Object.assign(new EventEmitter(), {
    statusCode: 200,
    status: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    json: jest.fn(),
  });

let stored;
let expiresAt;
const read = () => (Date.now() < expiresAt ? stored : null);
const write = (value, ttl) => {
  stored = value;
  expiresAt = Date.now() + Number(ttl) * 1000;
};

const originalTtl = process.env.IDEMPOTENCY_PENDING_TTL_SECONDS;

beforeEach(() => {
  jest.useFakeTimers();
  process.env.IDEMPOTENCY_PENDING_TTL_SECONDS = '1';
  stored = null;
  expiresAt = 0;
  jest.clearAllMocks();
  client.get.mockImplementation(async () => read());
  client.set.mockImplementation(async (_key, value, { NX, EX }) => {
    if (NX && read()) return null;
    write(value, EX);
    return 'OK';
  });
  client.eval.mockImplementation(async (script, { arguments: [expected, value, ttl, mode] }) => {
    expect(script).toContain('current ~= ARGV[1]');
    if (read() !== expected) return 0;
    write(mode === 'delete' ? null : value, ttl);
    return 1;
  });
});

afterEach(() => {
  jest.useRealTimers();
  if (originalTtl === undefined) delete process.env.IDEMPOTENCY_PENDING_TTL_SECONDS;
  else process.env.IDEMPOTENCY_PENDING_TTL_SECONDS = originalTtl;
});

test('a live handler keeps ownership beyond both original lease and storage expiry', async () => {
  const owner = response();
  const next = jest.fn();
  await idempotency(req, owner, next);
  await jest.advanceTimersByTimeAsync(2500);

  const duplicate = response();
  await idempotency(req, duplicate, next);
  expect(duplicate.status).toHaveBeenCalledWith(409);
  expect(next).toHaveBeenCalledTimes(1);

  owner.json({ created: true });
  owner.emit('finish');
  await jest.advanceTimersByTimeAsync(0);
  const calls = client.eval.mock.calls.length;
  await jest.advanceTimersByTimeAsync(2000);
  expect(client.eval).toHaveBeenCalledTimes(calls);

  const replay = response();
  await idempotency(req, replay, next);
  expect(replay.json).toHaveBeenCalledWith({ created: true });
  expect(next).toHaveBeenCalledTimes(1);
});

test('a crashed owner can be replaced and delayed renewal cannot modify the successor', async () => {
  const old = response();
  const successor = response();
  const next = jest.fn();
  await idempotency(req, old, next);

  // Advance the clock without running the old worker's renewal timer.
  jest.setSystemTime(Date.now() + 1100);
  await idempotency(req, successor, next);
  expect(next).toHaveBeenCalledTimes(2);
  const successorValue = read();
  successor.emit('close');

  const calls = client.eval.mock.calls.length;
  await jest.advanceTimersByTimeAsync(400);
  expect(client.eval).toHaveBeenCalledTimes(calls + 1);
  expect(read()).toBe(successorValue);

  await jest.advanceTimersByTimeAsync(700);
  const recovered = response();
  await idempotency(req, recovered, next);
  expect(next).toHaveBeenCalledTimes(3);
  recovered.emit('close');
});
