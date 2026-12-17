/**
 * Scopes RNG oracle state by network + RNG contract deployment.
 *
 * Pre-migration oracle state lives in the shared worker tables and in the
 * original oracle_seeds schema, all keyed only by worker name or commitment.
 * That is unsafe when one database is reused for another network or RNG
 * deployment: a cursor, lease, request binding or seed commitment can leak
 * across deployments.
 *
 * This migration moves oracle-owned cursor/lease state into oracle_cursors
 * and oracle_leases, both keyed by (deployment_id, name), and rebuilds
 * oracle_seeds with composite uniqueness on (deployment_id, commitment) and
 * (deployment_id, request_id).
 *
 * Legacy oracle_seeds rows are preserved as oracle_seeds_legacy unless the
 * operator explicitly approves an association by setting
 * ORACLE_LEGACY_DEPLOYMENT_ID while running migrations. With that variable
 * set, legacy seeds and the legacy oracle cursor are copied into the new
 * deployment-scoped tables; without it they remain quarantined and are never
 * revealed to a new deployment. Leases are intentionally not migrated:
 * ownership is ephemeral and must be re-acquired by a live worker.
 */

const LEGACY_SEED_TABLE = 'oracle_seeds_legacy';
const LEGACY_ORACLE_CURSOR = 'oracle';
const LEGACY_ASSOCIATION_ENV = 'ORACLE_LEGACY_DEPLOYMENT_ID';
const COPY_BATCH_SIZE = 500;

const tableExists = async (knex, table) => knex.schema.hasTable(table);

const createScopedSeedsTable = async (knex) => {
  await knex.schema.createTable('oracle_seeds', (table) => {
    table.increments('id').primary();
    table.string('deployment_id', 128).notNullable();
    table.string('commitment', 64).notNullable();
    table.string('seed', 64).notNullable();
    // u64 request id; numeric(20,0) holds the full u64 range. Unique per
    // deployment, not globally, so two deployments may use the same id.
    table.decimal('request_id', 20, 0).nullable();
    table.string('status', 20).notNullable().defaultTo('committed'); // committed, bound, revealed
    table.timestamp('created_at').defaultTo(knex.fn.now());
    table.timestamp('updated_at').defaultTo(knex.fn.now());

    table.unique(['deployment_id', 'commitment']);
    table.unique(['deployment_id', 'request_id']);
    table.index(['deployment_id', 'status']);
  });
};

const createScopedCursorTable = async (knex) => {
  await knex.schema.createTable('oracle_cursors', (table) => {
    table.string('deployment_id', 128).notNullable();
    table.string('name', 50).notNullable();
    table.string('cursor', 128).notNullable();
    table.timestamp('updated_at').defaultTo(knex.fn.now());

    table.unique(['deployment_id', 'name']);
  });
};

const createScopedLeaseTable = async (knex) => {
  await knex.schema.createTable('oracle_leases', (table) => {
    table.string('deployment_id', 128).notNullable();
    table.string('name', 50).notNullable();
    table.string('owner', 128).notNullable();
    table.bigInteger('expires_at').notNullable();
    table.timestamp('updated_at').defaultTo(knex.fn.now());

    table.unique(['deployment_id', 'name']);
  });
};

const copyLegacySeeds = async (knex, deploymentId) => {
  let lastId = 0;
  for (;;) {
    const rows = await knex(LEGACY_SEED_TABLE)
      .where('id', '>', lastId)
      .orderBy('id')
      .limit(COPY_BATCH_SIZE)
      .select('id', 'commitment', 'seed', 'request_id', 'status', 'created_at', 'updated_at');
    if (rows.length === 0) break;

    await knex('oracle_seeds').insert(
      rows.map((row) => ({
        deployment_id: deploymentId,
        commitment: row.commitment,
        seed: row.seed,
        request_id: row.request_id,
        status: row.status,
        created_at: row.created_at,
        updated_at: row.updated_at,
      }))
    );
    lastId = rows[rows.length - 1].id;
    if (rows.length < COPY_BATCH_SIZE) break;
  }
};

exports.up = async function (knex) {
  const seedsExist = await tableExists(knex, 'oracle_seeds');
  const legacySeedsExist = await tableExists(knex, LEGACY_SEED_TABLE);

  if (seedsExist && !legacySeedsExist) {
    await knex.schema.renameTable('oracle_seeds', LEGACY_SEED_TABLE);
  }
  if (!(await tableExists(knex, 'oracle_seeds'))) {
    await createScopedSeedsTable(knex);
  }
  if (!(await tableExists(knex, 'oracle_cursors'))) {
    await createScopedCursorTable(knex);
  }
  if (!(await tableExists(knex, 'oracle_leases'))) {
    await createScopedLeaseTable(knex);
  }

  const approvedDeploymentId = process.env[LEGACY_ASSOCIATION_ENV];
  if (approvedDeploymentId && (await tableExists(knex, LEGACY_SEED_TABLE))) {
    await copyLegacySeeds(knex, approvedDeploymentId);

    if (await tableExists(knex, 'worker_cursors')) {
      const legacyCursor = await knex('worker_cursors')
        .where({ name: LEGACY_ORACLE_CURSOR })
        .first();
      if (legacyCursor) {
        await knex('oracle_cursors')
          .insert({
            deployment_id: approvedDeploymentId,
            name: LEGACY_ORACLE_CURSOR,
            cursor: legacyCursor.cursor,
            updated_at: knex.fn.now(),
          })
          .onConflict(['deployment_id', 'name'])
          .merge({ cursor: legacyCursor.cursor, updated_at: knex.fn.now() });
      }
    }
  }

  if (await tableExists(knex, LEGACY_SEED_TABLE)) {
    const [{ n }] = await knex(LEGACY_SEED_TABLE).count('* as n');
    if (approvedDeploymentId || Number(n) === 0) {
      await knex.schema.dropTable(LEGACY_SEED_TABLE);
    }
  }
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('oracle_cursors');
  await knex.schema.dropTableIfExists('oracle_leases');

  if (!(await tableExists(knex, 'oracle_seeds'))) return;

  if (await tableExists(knex, LEGACY_SEED_TABLE)) {
    await knex.schema.dropTable('oracle_seeds');
    await knex.schema.renameTable(LEGACY_SEED_TABLE, 'oracle_seeds');
    return;
  }

  // The legacy table was dropped after an approved copy. Restore the old
  // global-uniqueness schema and copy back only the approved deployment's
  // rows; deployments created after this migration did not exist before it.
  const approvedDeploymentId = process.env[LEGACY_ASSOCIATION_ENV];
  const rows = approvedDeploymentId
    ? await knex('oracle_seeds').where({ deployment_id: approvedDeploymentId }).select('*')
    : [];
  await knex.schema.dropTable('oracle_seeds');
  await knex.schema.createTable('oracle_seeds', (table) => {
    table.increments('id').primary();
    table.string('commitment', 64).unique().notNullable();
    table.string('seed', 64).notNullable();
    table.decimal('request_id', 20, 0).nullable().unique();
    table.string('status', 20).notNullable().defaultTo('committed');
    table.timestamp('created_at').defaultTo(knex.fn.now());
    table.timestamp('updated_at').defaultTo(knex.fn.now());
    table.index(['status']);
  });
  if (rows.length > 0) {
    await knex('oracle_seeds').insert(
      rows.map((row) => ({
        commitment: row.commitment,
        seed: row.seed,
        request_id: row.request_id,
        status: row.status,
        created_at: row.created_at,
        updated_at: row.updated_at,
      }))
    );
  }
};
