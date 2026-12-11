const express = require('express');
const auth = require('../middleware/auth');
const requireRole = require('../middleware/requireRole');
const db = require('../config/db');
const signing = require('../services/associateSigning');

const router = express.Router();
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!/^Bearer \S+$/.test(req.headers.authorization || '')) {
    return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Bearer authorization is required' } });
  }
  next();
});
router.use(auth, requireRole('associate', 'partner'));

function endpoint(handle) {
  return async (req, res, next) => {
    try { res.json(await handle(req)); } catch (error) { next(error); }
  };
}

router.get('/credential', endpoint(async (req) => {
  const key = await signing.credential(db, req.user);
  const { rows } = await db.query(`
    SELECT public_key FROM public.signing_credentials WHERE user_id=$1 AND organization_id=$2
      AND revoked_at IS NOT NULL ORDER BY revoked_at DESC LIMIT 20`, [req.user.id, req.user.organization_id]);
  return { credential: key ? { fingerprint: key.fingerprint, public_key: key.public_key } : null,
    retired_keys: rows.map(row => row.public_key) };
}));
router.post('/enroll/challenge', endpoint(req => signing.beginEnrollment(req.user, req.body?.public_key)));
router.post('/enroll', endpoint(req => signing.finishEnrollment(req.user, req.body)));

module.exports = router;
