jest.mock('../../src/config/redis', () => ({
  client: { set: jest.fn(), get: jest.fn(), eval: jest.fn() },
}));
jest.mock('../../src/services/audit.service', () => ({
  normalizeValue: (value) => value,
  redactSensitive: (value) => value,
  log: jest.fn(),
}));
jest.mock('../../src/utils/logger', () => ({ error: jest.fn(), info: jest.fn() }));

const express = require('express');
const request = require('supertest');
const { client } = require('../../src/config/redis');
const idempotency = require('../../src/middleware/idempotency.middleware');
const errorHandler = require('../../src/middleware/errorHandler.middleware');

test('Redis failures and exhausted races block mutations, then recovery allows ownership and replay', async () => {
  const handler = jest.fn((_req, res) => res.status(201).json({ created: true }));
  const app = express();
  app.post('/mutation', idempotency, handler);
  app.use(errorHandler);
  const send = () => request(app).post('/mutation').set('Idempotency-Key', 'same-key');

  client.set.mockRejectedValueOnce(new Error('Redis disconnected'));
  const unavailable = await send();
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers['retry-after']).toBe('1');
  expect(unavailable.body.error.code).toBe('IDEMPOTENCY_UNAVAILABLE');
  expect(handler).not.toHaveBeenCalled();

  client.set.mockResolvedValue(null);
  client.get.mockResolvedValue(null);
  const raced = await send();
  expect(raced.status).toBe(503);
  expect(raced.body).toEqual(unavailable.body);
  expect(client.get).toHaveBeenCalledTimes(3);
  expect(handler).not.toHaveBeenCalled();

  let stored;
  client.set.mockImplementation(async (_key, value) => {
    if (stored) return null;
    stored = value;
    return 'OK';
  });
  client.get.mockImplementation(async () => stored);
  client.eval.mockImplementation(async (_script, { arguments: [expected, value] }) => {
    if (stored !== expected) return 0;
    stored = value;
    return 1;
  });

  const owned = await send();
  expect(owned.status).toBe(201);
  const replay = await send();
  expect(replay.status).toBe(201);
  expect(replay.body).toEqual(owned.body);
  expect(handler).toHaveBeenCalledTimes(1);
});
