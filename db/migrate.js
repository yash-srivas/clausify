const fs = require('fs');
const path = require('path');

let Pool, dotenv;
try {
  Pool = require('pg').Pool;
} catch {
  Pool = require(path.join(__dirname, '../backend/node_modules/pg')).Pool;
}
try {
  dotenv = require('dotenv');
} catch {
  dotenv = require(path.join(__dirname, '../backend/node_modules/dotenv'));
}
dotenv.config({ path: path.join(__dirname, '../backend/.env') });

const connectionString = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/legal_risk_analyzer';
const pool = new Pool({ connectionString });

async function migrate() {
  console.log('[Migrate] Applying database schema and ordered migrations...');
  try {
    const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf-8');
    await pool.query(schemaSql);
    const migrationsDir = path.join(__dirname, 'migrations');
    for (const filename of fs.readdirSync(migrationsDir).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) {
      await pool.query(fs.readFileSync(path.join(migrationsDir, filename), 'utf-8'));
      console.log(`[Migrate] Applied ${filename}`);
    }
    console.log('[Migrate] Schema successfully applied!');
  } catch (err) {
    console.error('[Migrate] Error applying schema or migrations:', err.code || err.name);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  migrate();
}

module.exports = migrate;
