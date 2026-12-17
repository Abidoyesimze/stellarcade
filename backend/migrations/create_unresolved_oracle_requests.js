/**
 * Knex migration for the oracle's unresolved-request store (#1720).
 *
 * When a RandomRequested event arrives for a commitment that has no stored
 * seed (the seed store was lost or restored incompletely), the worker used
 * to log and advance the cursor — the request was unrecoverable. Each row
 * here retains the request's public identity (rng contract, caller, request
 * id, commitment) so reconcileUnresolvedRequests can fulfil the original
 * request once the seed store is restored.
 *
 * The table deliberately stores no seed material: `commitment` is the public
 * sha256 commitment and `seed` never leaves oracle_seeds. Rows are removed
 * only after the request has been fulfilled and its game resolution
 * attempted, so an unresolved request is never dropped silently.
 */

exports.up = async function (knex) {
  const hasTable = await knex.schema.hasTable('unresolved_oracle_requests');
  if (hasTable) return;

  await knex.schema.createTable('unresolved_oracle_requests', (table) => {
    table.increments('id').primary();
    table.string('rng_contract_id', 64).notNullable();
    // u64 request id; numeric(20,0) holds the full u64 range.
    table.decimal('request_id', 20, 0).notNullable();
    table.string('caller', 64).notNullable();
    table.string('commitment', 64).notNullable();
    table.string('event_id', 128).nullable();
    table.integer('attempts').notNullable().defaultTo(0);
    table.string('last_error_code', 64).nullable();
    table.timestamp('created_at').defaultTo(knex.fn.now());
    table.timestamp('updated_at').defaultTo(knex.fn.now());

    // One row per on-chain request identity: repeated sightings of the same
    // RandomRequested event deduplicate onto this key.
    table.unique(['rng_contract_id', 'caller', 'request_id']);
    table.index(['commitment']);
  });
};

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('unresolved_oracle_requests');
};
