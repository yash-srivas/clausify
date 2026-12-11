const { Pool } = require('pg');
const config = require('./env');

const pool = process.env.NODE_ENV === 'test' && !config.databaseUrl ? {
  query: async () => { throw new Error('Database tests require an isolated CLAUSIFY_TEST_DATABASE_URL'); },
  connect: async () => { throw new Error('Database tests require an isolated CLAUSIFY_TEST_DATABASE_URL'); },
  end: async () => {},
  on: () => {},
} : new Pool({
  connectionString: config.databaseUrl,
});

pool.on('error', (err) => {
  console.error('[DB Pool Error]', err);
});

module.exports = {
  pool,
  query: (text, params) => pool.query(text, params),
  getClient: () => pool.connect(),
};

