const { Pool } = require('pg');
const { loadCheckpointStore } = require('../src/services/checkpointStore');
const { publishNext, auditInventory } = require('../src/services/checkpointPublisher');

async function main() {
  const [command] = process.argv.slice(2);
  if (!['init', 'publish', 'audit'].includes(command)) {
    throw new Error('Usage: node backend/scripts/checkpoints.js init|publish|audit');
  }
  const store = await loadCheckpointStore(process.env, { publisher: command !== 'audit', initialize: command === 'init' });
  if (command === 'init') return;
  if (!process.env.CHECKPOINT_DATABASE_URL) throw new Error('Checkpoint database configuration is missing');
  const pool = new Pool({ connectionString: process.env.CHECKPOINT_DATABASE_URL, max: 1, connectionTimeoutMillis: 5000 });
  const report = result => console.log(JSON.stringify(result));
  try {
    if (command === 'audit') {
      if (await auditInventory(pool, store, report)) process.exitCode = 1;
    } else {
      for (let index = 0; index < 1000; index++) {
        const result = await publishNext(pool, store);
        if (!result) break;
        report(result);
        if (result.state === 'RETRY') process.exitCode = 1;
      }
    }
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  // Database connection errors or PEM paths can contain credentials or operational details.
  console.error(error.state || 'Checkpoint command failed. Check configuration and store access.');
  process.exitCode = 1;
});
