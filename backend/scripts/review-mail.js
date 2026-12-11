const { publishNotice } = require('../src/services/reviewMail');
const { pool } = require('../src/config/db');

(async () => {
  try {
    if (!process.env.DATABASE_URL || new URL(process.env.DATABASE_URL).username !== 'clausify_runtime') {
      throw new Error('Restricted application login is required');
    }
    const { rows: [identity] } = await pool.query('SELECT current_user AS role');
    if (identity.role !== 'clausify_runtime') throw new Error('Restricted application login is required');
    for (let index = 0; index < 100; index += 1) {
      const result = await publishNotice();
      if (!result) break;
      console.log(result);
      if (result !== 'SENT') process.exitCode = 1;
    }
  } catch {
    console.error('Review mail processing failed');
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();
