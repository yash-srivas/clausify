const express = require('express');
const { param, body } = require('express-validator');
const contractsController = require('../controllers/contracts.controller');
const evidenceController = require('../controllers/evidence.controller');
const auth = require('../middleware/auth');
const requireRole = require('../middleware/requireRole');
const validate = require('../middleware/validate');
const { upload } = require('../utils/fileValidator');
const db = require('../config/db');
const { verifyContractAccess } = require('../services/contractAccess');
const { beginSubmission, beginPartnerDecision } = require('../services/associateSigning');

const router = express.Router();

function requireBearer(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!/^Bearer \S+$/.test(req.headers.authorization || '')) {
    return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Bearer authorization is required' } });
  }
  next();
}

for (const [suffix, handler] of [['verify', evidenceController.verifySubmission], ['export', evidenceController.exportSubmission],
  ['report', evidenceController.finalReport], ['pdf', evidenceController.originalSubmissionPdf]]) {
  router.get(`/:id/evidence/:snapshotId/${suffix}`, requireBearer, auth, [param('id').isUUID(), param('snapshotId').isUUID()], validate, handler);
}

router.get('/:id/signing/partners', requireBearer, auth, requireRole('associate'), [param('id').isUUID()], validate,
  async (req, res, next) => {
    try {
      const { rows: [contract] } = await db.query('SELECT uploaded_by,organization_id FROM contracts WHERE id=$1', [req.params.id]);
      verifyContractAccess(contract, req.user);
      const { rows } = await db.query(`SELECT id,name FROM users WHERE organization_id=$1 AND role='partner' AND is_active ORDER BY name,id`,
        [contract.organization_id]);
      res.json({ partners: rows });
    } catch (error) { next(error); }
  });
router.post('/:id/signing/challenge', requireBearer, auth, requireRole('associate'), [param('id').isUUID()], validate,
  async (req, res, next) => {
    try { res.json(await beginSubmission(req.user, req.params.id.toLowerCase(), req.body)); } catch (error) { next(error); }
  });
router.post('/:id/decision/challenge', requireBearer, auth, requireRole('partner'), [param('id').isUUID()], validate,
  async (req, res, next) => {
    try { res.json(await beginPartnerDecision(req.user, req.params.id.toLowerCase(), req.body)); } catch (error) { next(error); }
  });

router.use(auth);

// POST /api/contracts (Upload & Analyze single contract)
router.post(
  '/',
  upload.single('file'),
  [body('title').optional().custom(validate.rejectXss('Contract title'))],
  validate,
  contractsController.uploadContract
);

// POST /api/contracts/batch (Batch Ingestion of multiple contracts, up to 10 files)
router.post(
  '/batch',
  upload.array('files', 10),
  contractsController.uploadBatchContracts
);

// GET /api/contracts
router.get('/', contractsController.getContracts);

// GET /api/contracts/:id
router.get(
  '/:id',
  [param('id').isUUID().withMessage('Valid contract UUID is required')],
  validate,
  contractsController.getContractById
);

// GET /api/contracts/:id/file (Stream PDF)
router.get(
  '/:id/file',
  [param('id').isUUID().withMessage('Valid contract UUID is required')],
  validate,
  contractsController.streamContractFile
);

// GET /api/contracts/:id/findings
router.get(
  '/:id/findings',
  [param('id').isUUID().withMessage('Valid contract UUID is required')],
  validate,
  contractsController.getContractFindings
);

// POST /api/contracts/:id/reanalyze
router.post(
  '/:id/reanalyze',
  [
    param('id').isUUID().withMessage('Valid contract UUID is required'),
    body('template_id').optional().isUUID().withMessage('Valid template UUID is required'),
  ],
  validate,
  contractsController.reanalyzeContract
);

// POST /api/contracts/:id/submit (Associate submits)
router.post(
  '/:id/submit',
  requireBearer,
  requireRole('associate'),
  [param('id').isUUID().withMessage('Valid contract UUID is required')],
  validate,
  contractsController.submitForApproval
);

// Partner workflow approvals
router.post(
  '/:id/approve',
  requireRole('partner'),
  [param('id').isUUID().withMessage('Valid contract UUID is required')],
  validate,
  contractsController.approveContract
);

router.post(
  '/:id/reject',
  requireRole('partner'),
  [param('id').isUUID().withMessage('Valid contract UUID is required')],
  validate,
  contractsController.rejectContract
);

router.post(
  '/:id/request-changes',
  requireRole('partner'),
  [param('id').isUUID().withMessage('Valid contract UUID is required')],
  validate,
  contractsController.requestChanges
);

// GET /api/contracts/:id/report (JSON executive report)
router.get(
  '/:id/report',
  [param('id').isUUID().withMessage('Valid contract UUID is required')],
  validate,
  contractsController.getContractReport
);

// GET /api/contracts/:id/report/pdf (Downloadable PDF executive report)
router.get(
  '/:id/report/pdf',
  [param('id').isUUID().withMessage('Valid contract UUID is required')],
  validate,
  contractsController.exportContractPdfReport
);

// POST /api/contracts/:id/agent-review (Autonomous Agentic AI multi-step triage & verification)
router.post(
  '/:id/agent-review',
  [param('id').isUUID().withMessage('Valid contract UUID is required')],
  validate,
  contractsController.agentReviewContract
);

// GET /api/contracts/:id/progress (Server-Sent Events for real-time analysis pipeline progress)
router.get(
  '/:id/progress',
  [param('id').isUUID().withMessage('Valid contract UUID is required')],
  validate,
  contractsController.streamContractProgress
);

module.exports = router;

