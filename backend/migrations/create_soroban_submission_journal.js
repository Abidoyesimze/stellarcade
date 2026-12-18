exports.up = async (knex) => {
  await knex.schema.createTable('soroban_submission_journal', (table) => {
    table.string('operation_id', 64).primary();
    table.string('tx_hash', 64).notNullable();
    table.string('status', 16).notNullable();
    table.bigInteger('updated_ms').notNullable();
    table.integer('ledger');
    table.text('return_value_xdr');
    table.bigInteger('contract_error_code');
    table.index(['status', 'updated_ms']);
  });
  await knex.schema.createTable('soroban_submission_guard', (table) => {
    table.integer('id').primary();
  });
  await knex('soroban_submission_guard').insert({ id: 1 });
};

exports.down = async (knex) => {
  await knex.schema.dropTable('soroban_submission_guard');
  await knex.schema.dropTable('soroban_submission_journal');
};
