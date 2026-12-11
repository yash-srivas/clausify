const fs = require('fs');
const { pipeline } = require('stream/promises');
const db = require('../config/db');
const aiClient = require('../services/aiClient');
const workflow = require('../services/contractWorkflow');
const reportGenerator = require('../services/reportGenerator');
const progressTracker = require('../services/progressTracker');
const pipelineQueue = require('../services/pipelineQueue');
const { validatePdfMagicBytes, computeFileSha256 } = require('../utils/fileValidator');
const { encryptFileInPlace } = require('../utils/fileEncryption');
const { withVerifiedContractPdf } = require('../utils/verifiedContractPdf');
const { verifyContractAccess } = require('../services/contractAccess');
const { resolveAnalysisTemplate } = require('../services/analysisTemplate');
const { appendContractEvidence, evidenceTextDigest } = require('../services/contractEvidence');
const { freezeSubmission, readPendingSubmission } = require('../services/submissionEvidence');
const signing = require('../services/associateSigning');
const mail = require('../services/reviewMail');
const { readVerification, verifyPdf } = require('../services/submissionVerification');
const { createFinalReport, VERSION: FINAL_REPORT_VERSION } = require('../services/finalReviewReport');
const { materialFindings, loadReviewHistory } = require('../services/finalReviewPolicy');
const { EvidenceError, sha256, parseCanonical } = require('../services/evidenceFormat');
const { loadCheckpointStore } = require('../services/checkpointStore');
const { publishNext } = require('../services/checkpointPublisher');

async function autoPublishCheckpoints() {
  if (process.env.CHECKPOINT_AUTO_PUBLISH !== 'true') return;
  try {
    const store = await loadCheckpointStore(process.env, { publisher: true });
    for (let i = 0; i < 64; i++) {
      const res = await publishNext(db.pool, store);
      if (!res || res.state === 'RETRY') break;
    }
  } catch (err) {
    console.warn('[Checkpoint Auto-Publish]', err.message || err.state);
  }
}

// Core execution routine for ingestion and risk analysis
async function executePipeline(contractId, queuedRevision) {
  let analysisRevision;
  try {
    const job = await workflow.withLockedContract(contractId, async (client, contract) => {
      if (!contract) return null;
      if (queuedRevision) {
        if (contract.status !== workflow.STATUSES.PROCESSING || contract.workflow_revision !== queuedRevision) return null;
        return contract;
      }
      if (contract.status !== workflow.STATUSES.UPLOADED) return null;
      const updated = await workflow.transitionLockedContract(client, contract, workflow.STATUSES.PROCESSING);
      return { ...contract, workflow_revision: updated.workflow_revision };
    });
    if (!job) return;

    analysisRevision = job.workflow_revision;
    progressTracker.updateProgress(contractId, {
      stage: 'PARSING',
      progress: 20,
      message: 'Extracting text and verifying document pages...',
    });

    // 2. Call AI service /ingest
    const ingestRes = await aiClient.ingestContract({ contractId, analysisRevision });
    progressTracker.updateProgress(contractId, {
      stage: 'CHUNKING',
      progress: 45,
      message: 'Document parsed and chunked into clauses',
      details: { page_count: ingestRes?.page_count, chunk_count: ingestRes?.chunk_count },
    });

    progressTracker.updateProgress(contractId, {
      stage: 'EMBEDDING',
      progress: 65,
      message: 'Generating vector embeddings and semantic indexing...',
    });

    // 3. Call AI service /analyze
    progressTracker.updateProgress(contractId, {
      stage: 'ANALYZING',
      progress: 80,
      message: 'Evaluating risks against benchmark rules and LLM...',
    });

    const analyzeRes = await aiClient.analyzeContract({ contractId, analysisRevision });
    console.log(`[Pipeline] Contract ${contractId} successfully analyzed!`);

    progressTracker.updateProgress(contractId, {
      stage: 'COMPLETED',
      progress: 100,
      message: 'Contract risk analysis complete',
      details: { overall_risk_score: analyzeRes?.overall_risk_score, risk_band: analyzeRes?.risk_band },
    });
  } catch (err) {
    if (!analysisRevision) throw err;
    let reason = 'Analysis pipeline failed';
    if (err.code === 'AI_SERVICE_UNAVAILABLE') {
      reason = 'AI microservice is currently offline. Please ensure the AI service is running and retry.';
    } else if (err.response?.data?.detail?.error?.message) {
      reason = err.response.data.detail.error.message;
    } else if (err.response?.data?.detail?.error?.code) {
      reason = err.response.data.detail.error.code;
    } else if (err.message) {
      reason = err.message;
    }

    const failed = await db.query(
      `UPDATE contracts
       SET status = 'failed', failure_reason = $1, updated_at = ${workflow.nextUpdatedAt},
           review_revision = review_revision + 1, analysis_ingested_fingerprint = NULL
       WHERE id = $2 AND status = 'processing' AND ${workflow.revision()} = $3`,
      [reason, contractId, analysisRevision]
    );
    if (!failed.rowCount) return;
    console.error(`[Pipeline Error] Contract ${contractId} failed:`, reason);

    progressTracker.updateProgress(contractId, {
      stage: 'FAILED',
      progress: 100,
      message: reason,
    });
  }
}

// Queue-managed pipeline invoker to respect server resource limits
function runAsyncPipeline(contractId, queuedRevision) {
  return pipelineQueue.enqueue(contractId, () => executePipeline(contractId, queuedRevision)).catch((err) => {
    console.error(`[Queue Error] Contract ${contractId} execution failed:`, err);
  });
}

async function persistUploadedContract(client, { orgId, title, file, fileHash, actor, templateId }) {
  const result = await client.query(
    `INSERT INTO contracts (
      organization_id, title, original_filename, file_path, file_hash, uploaded_by, template_id, status, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'uploaded', NOW(), NOW())
    RETURNING id, organization_id, title, original_filename, file_path, template_id, status, created_at`,
    [orgId, title, file.originalname, file.path, fileHash, actor.id, templateId]
  );
  const contract = result.rows[0];
  await appendContractEvidence(client, {
    contractId: contract.id, action: 'contract_uploaded', actor, before: null, after: '0',
    affected: { template_id: templateId }, changes: { after: contract.status, pdf_sha256: fileHash },
  });
  return contract;
}

// POST /api/contracts (Upload & Trigger Analysis)
async function uploadContract(req, res, next) {
  try {
    if (!req.file) {
      return res.status(400).json({
        error: { code: 'FILE_REQUIRED', message: 'PDF file upload is required' },
      });
    }

    // Verify magic bytes
    if (!validatePdfMagicBytes(req.file.path)) {
      try {
        fs.unlinkSync(req.file.path);
      } catch (e) {}
      return res.status(400).json({
        error: { code: 'INVALID_PDF_HEADER', message: 'Uploaded file is not a valid PDF document' },
      });
    }

    // Compute checksum for deduplication
    const fileHash = await computeFileSha256(req.file.path);
    const orgId = req.user.organization_id || null;

    // Prevent duplicate upload from the same user within organization
    const dupRes = await db.query(
      `SELECT id, title, status FROM contracts
       WHERE uploaded_by = $1 AND file_hash = $2 AND status != 'failed'
         AND (organization_id = $3 OR (organization_id IS NULL AND $3 IS NULL))
       ORDER BY created_at DESC LIMIT 1`,
      [req.user.id, fileHash, orgId]
    );

    if (dupRes.rows.length > 0) {
      try {
        fs.unlinkSync(req.file.path);
      } catch (e) {}
      return res.status(409).json({
        error: {
          code: 'DUPLICATE_DOCUMENT',
          message: `A contract with identical content was already uploaded ("${dupRes.rows[0].title}").`,
          existing_contract_id: dupRes.rows[0].id,
          status: dupRes.rows[0].status,
        },
      });
    }

    const title = (req.body.title || req.file.originalname).trim();
    const templateId = await resolveAnalysisTemplate(orgId, req.body.template_id);
    await encryptFileInPlace(req.file.path);

    const contract = await workflow.withTransaction(async (client) => {
      const uploaded = await persistUploadedContract(client, { orgId, title, file: req.file, fileHash, actor: req.user, templateId });
      // Keep the file if a successful COMMIT loses its acknowledgement.
      req.file = undefined;
      return uploaded;
    });
    res.locals.entityId = contract.id;

    progressTracker.updateProgress(contract.id, {
      stage: 'QUEUED',
      progress: 5,
      message: 'Contract uploaded and queued for analysis',
    });

    // Respond 202 immediately per Section 6.3
    res.status(202).json({
      message: 'Contract uploaded successfully and queued for analysis',
      contract,
    });

    // Run pipeline in background
    runAsyncPipeline(contract.id);
  } catch (err) {
    if (req.file && fs.existsSync(req.file.path)) {
      try {
        fs.unlinkSync(req.file.path);
      } catch (e) {}
    }
    next(err);
  }
}

// POST /api/contracts/batch (Batch Ingestion of multiple contracts)
async function uploadBatchContracts(req, res, next) {
  const files = req.files;
  if (!files || !Array.isArray(files) || files.length === 0) {
    return res.status(400).json({
      error: { code: 'FILES_REQUIRED', message: 'At least one PDF file must be provided in files field' },
    });
  }

  // The controller owns batch cleanup once Multer has handed it the files.
  req.files = [];
  const stagedPaths = new Set(files.map((file) => file.path));
  const discard = (filePath) => {
    if (!stagedPaths.delete(filePath)) return;
    try { fs.unlinkSync(filePath); } catch (e) {}
  };

  try {
    const orgId = req.user.organization_id || null;
    const templateId = await resolveAnalysisTemplate(orgId, req.body.template_id);

    const results = [];
    const seenHashesInBatch = new Set();

    for (const file of files) {
      // 1. Verify magic bytes
      if (!validatePdfMagicBytes(file.path)) {
        discard(file.path);
        results.push({
          original_filename: file.originalname,
          success: false,
          error: { code: 'INVALID_PDF_HEADER', message: 'Uploaded file is not a valid PDF document' },
        });
        continue;
      }

      // 2. Compute checksum
      let fileHash;
      try {
        fileHash = await computeFileSha256(file.path);
      } catch (e) {
        discard(file.path);
        results.push({
          original_filename: file.originalname,
          success: false,
          error: { code: 'HASH_COMPUTATION_FAILED', message: 'Failed to compute file checksum' },
        });
        continue;
      }

      // 3. Intra-batch duplicate check
      if (seenHashesInBatch.has(fileHash)) {
        discard(file.path);
        results.push({
          original_filename: file.originalname,
          success: false,
          error: { code: 'DUPLICATE_IN_BATCH', message: 'Identical file appears more than once in this batch' },
        });
        continue;
      }
      seenHashesInBatch.add(fileHash);

      // 4. Database duplicate check
      const dupRes = await db.query(
        `SELECT id, title, status FROM contracts
         WHERE uploaded_by = $1 AND file_hash = $2 AND status != 'failed'
           AND (organization_id = $3 OR (organization_id IS NULL AND $3 IS NULL))
         ORDER BY created_at DESC LIMIT 1`,
        [req.user.id, fileHash, orgId]
      );

      if (dupRes.rows.length > 0) {
        discard(file.path);
        results.push({
          original_filename: file.originalname,
          success: false,
          error: {
            code: 'DUPLICATE_DOCUMENT',
            message: `A contract with identical content was already uploaded ("${dupRes.rows[0].title}").`,
            existing_contract_id: dupRes.rows[0].id,
            status: dupRes.rows[0].status,
          },
        });
        continue;
      }

      // 5. Valid contract - encrypt at rest if configured, save and queue
      await encryptFileInPlace(file.path);
      const title = file.originalname.replace(/\.[^/.]+$/, '').trim();
      const contract = await workflow.withTransaction(async (client) => {
        const uploaded = await persistUploadedContract(client, { orgId, title, file, fileHash, actor: req.user, templateId });
        // Protect this file before COMMIT, whose outcome can be unknown if the connection drops.
        stagedPaths.delete(file.path);
        return uploaded;
      });

      progressTracker.updateProgress(contract.id, {
        stage: 'QUEUED',
        progress: 5,
        message: 'Contract uploaded in batch and queued for analysis',
      });

      // Enqueue in worker queue
      runAsyncPipeline(contract.id);

      results.push({
        original_filename: file.originalname,
        success: true,
        contract,
      });
    }

    const succeededCount = results.filter((r) => r.success).length;
    const failedCount = results.length - succeededCount;

    if (succeededCount === 0) {
      return res.status(400).json({
        message: 'All uploaded files in batch failed validation',
        total: results.length,
        succeeded: 0,
        failed: failedCount,
        results,
      });
    }

    return res.status(202).json({
      message: `Batch processed: ${succeededCount} queued, ${failedCount} rejected`,
      total: results.length,
      succeeded: succeededCount,
      failed: failedCount,
      results,
    });
  } catch (err) {
    for (const filePath of stagedPaths) discard(filePath);
    next(err);
  }
}

// GET /api/contracts
async function getContracts(req, res, next) {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
    const offset = (page - 1) * limit;
    const { status, mine, search } = req.query;

    let queryText = `
      SELECT c.id, c.organization_id, c.title, c.original_filename, c.page_count, c.status,
             c.failure_reason, c.overall_risk_score, c.created_at, c.updated_at, c.analyzed_at,
             c.review_revision::text AS review_revision,
             u.id AS uploader_id, u.name AS uploader_name, u.email AS uploader_email,
             t.id AS template_id, t.name AS template_name,
             c.status IN ('in_review', 'analyzed') AND COALESCE((
               SELECT a.decision = 'changes_requested' FROM public.approvals a
               WHERE a.contract_id = c.id ORDER BY a.decided_at DESC, a.id DESC LIMIT 1
             ), false) AS changes_requested,
             (SELECT s.partner_id FROM public.submission_signatures s
              JOIN public.evidence_snapshots es ON es.id = s.snapshot_id
              WHERE s.contract_id = c.id ORDER BY es.pending_review_revision DESC LIMIT 1) AS assigned_partner_id
      FROM contracts c
      LEFT JOIN users u ON c.uploaded_by = u.id
      LEFT JOIN templates t ON c.template_id = t.id AND (t.organization_id = c.organization_id OR t.organization_id IS NULL)
      WHERE 1=1
    `;
    const params = [req.user.organization_id, req.user.id];
    queryText += ' AND (c.organization_id = $1 OR (c.organization_id IS NULL AND c.uploaded_by = $2))';

    if (req.user.role === 'partner') {
      queryText += ` AND (
        NOT EXISTS (SELECT 1 FROM public.submission_signatures s WHERE s.contract_id = c.id)
        OR (SELECT s.partner_id FROM public.submission_signatures s
            JOIN public.evidence_snapshots es ON es.id = s.snapshot_id
            WHERE s.contract_id = c.id ORDER BY es.pending_review_revision DESC LIMIT 1) = $2
      )`;
    }

    if (status) {
      params.push(status);
      queryText += ` AND c.status = $${params.length}`;
    }

    // Associates can see their own contracts, or if mine=true requested
    if (mine === 'true' || req.user.role === 'associate') {
      queryText += ' AND c.uploaded_by = $2';
    }

    if (search) {
      params.push(`%${search.trim()}%`);
      queryText += ` AND (c.title ILIKE $${params.length} OR c.original_filename ILIKE $${params.length})`;
    }

    const countRes = await db.query(
      `SELECT count(*) FROM (${queryText}) AS total_count`,
      params
    );
    const total = parseInt(countRes.rows[0].count, 10);

    params.push(limit, offset);
    queryText += ` ORDER BY c.created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`;

    const result = await db.query(queryText, params);

    return res.status(200).json({
      contracts: result.rows,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/contracts/:id
async function getContractById(req, res, next) {
  const { id } = req.params;
  try {
    const contractRes = await db.query(
      `SELECT c.id, c.organization_id, c.title, c.original_filename, c.file_path, c.page_count, c.uploaded_by,
              c.template_id, c.status, c.failure_reason, c.overall_risk_score, c.file_hash, c.created_at, c.updated_at, c.analyzed_at,
              c.review_revision::text AS review_revision, u.name AS uploader_name, u.email AS uploader_email,
              t.name AS template_name, t.version AS template_version,
              (SELECT s.partner_id FROM public.submission_signatures s
               JOIN public.evidence_snapshots es ON es.id = s.snapshot_id
               WHERE s.contract_id = c.id ORDER BY es.pending_review_revision DESC LIMIT 1) AS assigned_partner_id
       FROM contracts c
       LEFT JOIN users u ON c.uploaded_by = u.id
       LEFT JOIN templates t ON c.template_id = t.id AND (t.organization_id = c.organization_id OR t.organization_id IS NULL)
       WHERE c.id = $1`,
      [id]
    );

    if (contractRes.rows.length === 0) {
      return res.status(404).json({
        error: { code: 'CONTRACT_NOT_FOUND', message: 'Contract not found' },
      });
    }

    const contract = contractRes.rows[0];

    // Validate access (tenant boundary + role ownership)
    verifyContractAccess(contract, req.user);

    // Fetch approvals / history
    const approvalsRes = await db.query(
      `SELECT a.*, u.name AS decided_by_name, u.role AS decided_by_role
       FROM approvals a
       JOIN users u ON a.decided_by = u.id
       WHERE a.contract_id = $1
       ORDER BY a.decided_at DESC, a.id DESC`,
      [id]
    );

    return res.status(200).json({
      contract,
      approvals: approvalsRes.rows,
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/contracts/:id/file (Stream PDF)
async function streamContractFile(req, res, next) {
  const { id } = req.params;
  try {
    const result = await db.query(
      `SELECT c.id, c.organization_id, c.uploaded_by, c.file_path, c.original_filename, c.file_hash,
              (SELECT s.partner_id FROM public.submission_signatures s
               JOIN public.evidence_snapshots es ON es.id = s.snapshot_id
               WHERE s.contract_id = c.id ORDER BY es.pending_review_revision DESC LIMIT 1) AS assigned_partner_id
       FROM contracts c WHERE c.id = $1`,
      [id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({
        error: { code: 'CONTRACT_NOT_FOUND', message: 'Contract not found' },
      });
    }

    const contract = result.rows[0];
    verifyContractAccess(contract, req.user);

    await withVerifiedContractPdf(contract.file_path, contract.file_hash, async (stream, size) => {
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(contract.original_filename)}"`);
      res.setHeader('Content-Length', size.toString());
      await pipeline(stream, res);
    });
  } catch (err) {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    next(err);
  }
}

// GET /api/contracts/:id/findings
async function getContractFindings(req, res, next) {
  const { id } = req.params;
  try {
    const data = await workflow.withLockedContract(id, async (client, contract) => {
      verifyContractAccess(contract, req.user);
      if ([workflow.STATUSES.ESCALATED, workflow.STATUSES.APPROVED, workflow.STATUSES.REJECTED].includes(contract.status)) {
        const frozen = contract.status === workflow.STATUSES.ESCALATED
          ? await readPendingSubmission(client, contract, req.user.id)
          : await readFinalizedSnapshot(client, contract, req.user.id);
        if (frozen) {
          const { title, original_filename, overall_risk_score } = frozen.payload.contract;
          return {
            contract: { id, status: contract.status, review_revision: contract.review_revision, title, original_filename,
              overall_risk_score: overall_risk_score === null ? null : Number(overall_risk_score),
              analysis_context: frozen.payload.analysis?.publication?.context ?? null,
              submission_snapshot: { id: frozen.snapshot_id, sha256: frozen.snapshot_sha256,
                ...(frozen.final_report ? { final_report: true } : {}) } },
            findings: frozen.payload.findings.map((finding) => ({ ...finding, page: finding.page == null ? null : Number(finding.page) })),
          };
        }
      }
      const result = await client.query(
        `SELECT f.*, tc.title AS template_clause_title, editor.name AS associate_editor_name
         FROM findings f
         LEFT JOIN users editor ON editor.id = f.associate_edited_by
         LEFT JOIN template_clauses tc ON f.template_clause_id = tc.id AND EXISTS (
           SELECT 1 FROM templates t WHERE t.id = tc.template_id
             AND (t.organization_id = $2 OR t.organization_id IS NULL)
         )
         WHERE f.contract_id = $1
         ORDER BY f.page ASC NULLS LAST, f.created_at ASC, f.id ASC`,
        [id, contract.organization_id]
      );
      const { status, review_revision, title, original_filename, overall_risk_score, analysis_context } = contract;
      return { contract: { id, status, review_revision, title, original_filename, overall_risk_score, analysis_context, submission_snapshot: null }, findings: result.rows };
    });
    return res.status(200).json(data);
  } catch (err) {
    next(err);
  }
}

async function readFinalizedSnapshot(client, contract, actorId) {
  const { rows: [approval] } = await client.query(`
    SELECT a.evidence_snapshot_id, EXISTS (SELECT 1 FROM public.final_review_reports r WHERE r.approval_id=a.id) AS final_report
    FROM public.approvals a WHERE a.contract_id=$1 AND a.decision=$2
    ORDER BY a.decided_at DESC LIMIT 1`, [contract.id, contract.status]);
  if (!approval?.evidence_snapshot_id) return null; // pre-evidence historical approval
  const { rows: [row] } = await client.query('SELECT * FROM public.read_submission_evidence($1,$2,$3)',
    [contract.id, approval.evidence_snapshot_id, actorId]);
  if (!row || sha256(row.snapshot_bytes) !== row.snapshot_sha256) {
    throw workflow.workflowConflict('SUBMISSION_SNAPSHOT_INVALID', 'Finalized submission snapshot failed verification');
  }
  return { snapshot_id: approval.evidence_snapshot_id, snapshot_sha256: row.snapshot_sha256,
    final_report: approval.final_report, payload: parseCanonical(row.snapshot_bytes) };
}

// POST /api/contracts/:id/reanalyze
async function reanalyzeContract(req, res, next) {
  const { id } = req.params;
  const { template_id } = req.body;

  try {
    const job = await workflow.withLockedContract(id, async (client, contract) => {
      verifyContractAccess(contract, req.user);
      if (contract.status === workflow.STATUSES.PROCESSING || contract.status === workflow.STATUSES.UPLOADED) {
        throw workflow.workflowConflict('ANALYSIS_ALREADY_IN_PROGRESS', 'Contract is currently being analyzed. Please wait for completion.');
      }
      if (!workflow.canTransition(contract.status, workflow.STATUSES.PROCESSING)) {
        throw workflow.workflowConflict('INVALID_STATUS_TRANSITION', 'Contract cannot be reanalyzed in its current state');
      }
      const templateId = await resolveAnalysisTemplate(contract.organization_id, template_id || contract.template_id, client, {
        allowArchived: !template_id,
      });
      const { rows: [edits] } = await client.query(`
        SELECT EXISTS (SELECT 1 FROM public.findings WHERE contract_id=$1 AND associate_replacement IS NOT NULL) AS has_edits`, [id]);
      if (edits.has_edits) {
        throw workflow.workflowConflict('MANUAL_CLAUSES_PRESENT', 'Reanalysis would discard Associate-edited clauses. Continue editing the current review.');
      }
      return workflow.transitionLockedContract(client, contract, workflow.STATUSES.PROCESSING, { templateId });
    });

    progressTracker.updateProgress(id, {
      stage: 'QUEUED',
      progress: 5,
      message: 'Reanalysis queued',
    });

    // Trigger pipeline
    res.locals.entityId = id;
    res.status(202).json({
      message: 'Reanalysis started',
      contract_id: id,
    });

    runAsyncPipeline(id, job.workflow_revision);
  } catch (err) {
    next(err);
  }
}

// POST /api/contracts/:id/submit (Associate submits for approval)
async function submitForApproval(req, res, next) {
  const { id } = req.params;
  try {
    const challenge = await signing.reserveChallenge(req.user, req.body, 'submit', id);
    const { workflow_revision: _revision, ...updated } = await workflow.withLockedContract(id, async (client, contract) => {
      verifyContractAccess(contract, req.user);
      workflow.assertReviewEditable(contract.status);
      workflow.assertReviewRevision(req.body?.review_revision, contract.review_revision);
      const pdfLength = await signing.pdfLength(contract);
      const escalated = await workflow.transitionLockedContract(client, contract, workflow.STATUSES.ESCALATED);
      const frozen = await freezeSubmission(client, contract, req.user.id, escalated.review_revision, pdfLength);
      const proof = await signing.finalizeSignature(client, contract, req.user, challenge, req.body.signature, escalated, frozen);
      await appendContractEvidence(client, {
        contractId: id, action: 'review_submitted', actor: req.user, before: contract.review_revision, after: escalated.review_revision,
        affected: { template_id: contract.template_id, snapshot_id: frozen.snapshot_id,
          ...(proof.respondsTo ? { responds_to: proof.respondsTo } : {}) },
        changes: { before: contract.status, after: escalated.status, recorded_pdf_sha256: contract.file_hash,
          snapshot_sha256: frozen.snapshot_sha256, signing_proof_sha256: proof.digest },
      });
      await signing.assertEvidenceBudget(client, contract.id, frozen.snapshot_id, req.user.id);
      await mail.enqueueNotice(client, frozen.snapshot_id, 'submitted', proof.partnerId);
      return { ...escalated, submission_snapshot: { id: frozen.snapshot_id, sha256: frozen.snapshot_sha256 } };
    });
    await autoPublishCheckpoints();
    res.locals.entityId = id;
    return res.status(200).json({
      message: 'Contract submitted for partner review',
      contract: updated,
    });
  } catch (err) {
    next(err);
  }
}

async function recordPartnerDecision(req, res, next, { decision, nextStatus, message }) {
  const { id } = req.params;
  const { note, review_revision: expectedRevision } = req.body || {};
  try {
    if (note != null && (typeof note !== 'string' || note.length > 4000)) {
      throw Object.assign(new Error('Decision notes must be text up to 4000 characters'), { status: 400, code: 'INVALID_DECISION_NOTE' });
    }
    if (decision === 'changes_requested' && !note?.trim()) {
      throw Object.assign(new Error('Enter feedback before requesting changes'), { status: 400, code: 'PARTNER_FEEDBACK_REQUIRED' });
    }
    const hasPartnerSig = Boolean(req.body?.challenge_id || req.body?.signature || req.body?.otp);
    if (process.env.REQUIRE_PARTNER_SIGNATURE === 'true' && !hasPartnerSig) {
      throw workflow.workflowConflict('PARTNER_SIGNATURE_REQUIRED', 'Sign this decision with your Partner signing key and verification code.');
    }
    const partnerChallenge = hasPartnerSig ? await signing.reserveChallenge(req.user, req.body, 'decision', id) : null;
    const updated = await workflow.withLockedContract(id, async (client, contract) => {
      verifyContractAccess(contract, req.user);
      if (contract.status !== workflow.STATUSES.ESCALATED || typeof expectedRevision !== 'string' || expectedRevision !== contract.review_revision) {
        throw workflow.workflowConflict('STALE_REVIEW_DECISION', 'This review is no longer pending at the requested revision. Refresh the queue before deciding.');
      }
      const frozen = await readPendingSubmission(client, contract, req.user.id);
      if (!frozen) {
        throw workflow.workflowConflict('SUBMISSION_SNAPSHOT_REQUIRED', 'This pending review has no frozen submission. It requires controlled reopening and resubmission.');
      }
      if (req.body?.snapshot_id !== frozen.snapshot_id) {
        throw workflow.workflowConflict('STALE_REVIEW_DECISION', 'The decision must identify the exact pending snapshot.');
      }
      const { verified, input, receipt } = await readVerification(client, contract, frozen.snapshot_id, req.user.id, { requireCheckpoint: true });
      if (!verified.signingStatus || verified.signingStatus.status !== 'VERIFIED_LOCAL_SIGNATURE') {
        throw workflow.workflowConflict('VERIFIED_ASSOCIATE_SIGNATURE_REQUIRED', 'This submission needs a current, independently verified Associate signature.');
      }
      if (verified.signingStatus.partner_id !== req.user.id) {
        throw Object.assign(new Error('This review was assigned to a different Partner'), { status: 403, code: 'PARTNER_NOT_ASSIGNED' });
      }
      await verifyPdf(verified);
      const material = materialFindings(verified.snapshot.findings);
      const exceptions = decision === 'approved' ? material.map(finding => finding.id) : [];
      if (exceptions.length && (req.body?.acknowledge_material_risks !== true || !note?.trim())) {
        throw Object.assign(new Error('Acknowledge the material findings and record the approval rationale, or request changes.'),
          { status: 400, code: 'MATERIAL_RISK_ACKNOWLEDGMENT_REQUIRED' });
      }
      const history = decision !== 'changes_requested' ? await loadReviewHistory(client, input, contract.organization_id) : [];

      const partnerProof = partnerChallenge
        ? await signing.verifyPartnerDecision(client, contract, req.user, partnerChallenge, req.body.signature, {
            decision, note: note || null, snapshotId: frozen.snapshot_id,
          })
        : null;

      const { workflow_revision: _revision, ...snapshot } = await workflow.transitionLockedContract(client, contract, nextStatus);
      const approval = await client.query(
        `INSERT INTO approvals (contract_id, decided_by, decision, note, decided_at, evidence_snapshot_id)
         VALUES ($1, $2, $3, $4, clock_timestamp(), $5)
         RETURNING id, note, to_char(decided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS decided_at`,
        [id, req.user.id, decision, note || null, frozen.snapshot_id]
      );
      const accepted = approval.rows[0];
      const changes = { before: contract.status, after: snapshot.status, decision, note_sha256: evidenceTextDigest(accepted.note),
        snapshot_sha256: frozen.snapshot_sha256, actor_name: req.user.name ?? null, decided_at: accepted.decided_at,
        ...(partnerProof || {}) };
      if (decision !== 'changes_requested') {
        let report;
        try {
          report = await createFinalReport(verified, { approvalId: accepted.id, decision, decidedAt: accepted.decided_at,
            partner: req.user, note: accepted.note, finalRevision: snapshot.review_revision,
            sequence: String(input.eventBytes.length + 1), history, receipt: receipt?.payload, exceptions,
            partnerSigned: Boolean(partnerProof) });
        } catch (error) {
          console.error('Final review rendering failed', { contractId: id, snapshotId: frozen.snapshot_id, code: error.code || error.name });
          throw Object.assign(new Error('The PDF could not be issued. The decision was not recorded and can be retried.'),
            { status: 503, code: 'FINAL_REPORT_GENERATION_FAILED' });
        }
        changes.final_report_sha256 = sha256(report);
        changes.final_report_version = FINAL_REPORT_VERSION;
        if (exceptions.length) changes.material_risk_acknowledgment = { policy: 'high-or-source-review.v1', finding_ids: exceptions };
        await client.query('INSERT INTO public.final_review_reports (snapshot_id,approval_id,pdf_bytes,pdf_sha256) VALUES ($1,$2,$3,$4)',
          [frozen.snapshot_id, accepted.id, report, changes.final_report_sha256]);
      }
      await appendContractEvidence(client, {
        contractId: id, action: 'partner_decision', actor: req.user, before: expectedRevision, after: snapshot.review_revision,
        affected: { approval_id: approval.rows[0].id, snapshot_id: frozen.snapshot_id },
        changes,
      });
      await signing.assertEvidenceBudget(client, contract.id, frozen.snapshot_id, req.user.id);
      await mail.enqueueNotice(client, frozen.snapshot_id, decision, verified.signingStatus.associate_id);
      return snapshot;
    });
    await autoPublishCheckpoints();
    res.locals.entityId = id;
    return res.status(200).json({ message, contract: updated });
  } catch (err) {
    if (err instanceof EvidenceError) {
      err.status = err.state === 'UNAVAILABLE' ? 503 : 409;
      err.code = err.state === 'UNAVAILABLE' ? 'EVIDENCE_UNAVAILABLE' : 'EVIDENCE_MISMATCH';
    }
    next(err);
  }
}

// POST /api/contracts/:id/approve (Partner approves)
function approveContract(req, res, next) {
  return recordPartnerDecision(req, res, next, {
    decision: 'approved', nextStatus: workflow.STATUSES.APPROVED, message: 'Contract approved successfully',
  });
}

// POST /api/contracts/:id/reject (Partner rejects)
function rejectContract(req, res, next) {
  return recordPartnerDecision(req, res, next, {
    decision: 'rejected', nextStatus: workflow.STATUSES.REJECTED, message: 'Contract rejected',
  });
}

// POST /api/contracts/:id/request-changes (Partner requests changes)
function requestChanges(req, res, next) {
  return recordPartnerDecision(req, res, next, {
    decision: 'changes_requested', nextStatus: workflow.STATUSES.IN_REVIEW, message: 'Changes requested, returned to associate review',
  });
}

// GET /api/contracts/:id/report/pdf (Direct PDF report download)
async function exportContractPdfReport(req, res, next) {
  const { id } = req.params;
  try {
    const reportData = await reportGenerator.getContractReportData(id, req.user);

    const safeTitle = (reportData.contract.title || reportData.contract.original_filename || 'Contract')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 40);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Clausify-Risk-Report-${safeTitle}.pdf"`);

    reportGenerator.buildPdfReport(reportData, res);
  } catch (err) {
    next(err);
  }
}

// GET /api/contracts/:id/report (JSON structured report or PDF via ?format=pdf)
async function getContractReport(req, res, next) {
  const { id } = req.params;
  const { format } = req.query;

  try {
    if (format === 'pdf') {
      return exportContractPdfReport(req, res, next);
    }

    const reportData = await reportGenerator.getContractReportData(id, req.user);

    res.json({
      report: reportData,
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/contracts/:id/progress (Server-Sent Events)
async function streamContractProgress(req, res, next) {
  const { id } = req.params;

  try {
    const contractRes = await db.query(
      'SELECT id, organization_id, title, status, failure_reason, overall_risk_score, uploaded_by FROM contracts WHERE id = $1',
      [id]
    );

    if (contractRes.rows.length === 0) {
      return res.status(404).json({
        error: { code: 'CONTRACT_NOT_FOUND', message: 'Contract not found' },
      });
    }

    const contract = contractRes.rows[0];
    verifyContractAccess(contract, req.user);

    // Set SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const sendSse = (eventType, data) => {
      res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    // If contract is already in a terminal state
    const isTerminal = ['analyzed', 'in_review', 'escalated', 'approved', 'rejected', 'failed'].includes(contract.status);

    if (isTerminal) {
      const isFailed = contract.status === 'failed';
      sendSse('progress', {
        contractId: id,
        stage: isFailed ? 'FAILED' : 'COMPLETED',
        progress: 100,
        message: isFailed ? (contract.failure_reason || 'Analysis failed') : 'Contract analysis completed',
        status: contract.status,
        overall_risk_score: contract.overall_risk_score,
        timestamp: new Date().toISOString(),
      });
      return res.end();
    }

    // Initial state
    const cached = progressTracker.getProgress(id);
    const initialProgress = cached || {
      contractId: id,
      stage: contract.status === 'processing' ? 'PARSING' : 'QUEUED',
      progress: contract.status === 'processing' ? 20 : 5,
      message: contract.status === 'processing' ? 'Processing contract...' : 'Queued for analysis',
      status: contract.status,
      timestamp: new Date().toISOString(),
    };
    sendSse('progress', initialProgress);

    // Heartbeat every 15 seconds
    const heartbeatTimer = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 15000);

    const onProgress = (event) => {
      sendSse('progress', event);
      if (event.stage === 'COMPLETED' || event.stage === 'FAILED') {
        cleanup();
        res.end();
      }
    };

    progressTracker.on(`progress:${id}`, onProgress);

    const cleanup = () => {
      clearInterval(heartbeatTimer);
      progressTracker.removeListener(`progress:${id}`, onProgress);
    };

    req.on('close', cleanup);
  } catch (err) {
    next(err);
  }
}

// POST /api/contracts/:id/agent-review (Autonomous Agentic AI workflow with HITL checkpoint)
async function agentReviewContract(req, res, next) {
  try {
    const { id } = req.params;
    const posture = req.body?.posture || 'balanced';
    const categories = Array.isArray(req.body?.categories) ? req.body.categories : null;

    const contractRes = await db.query(
      `SELECT id, uploaded_by, organization_id, status FROM contracts WHERE id = $1`,
      [id]
    );
    if (contractRes.rows.length === 0) {
      return res.status(404).json({
        error: { code: 'CONTRACT_NOT_FOUND', message: 'Contract not found' },
      });
    }
    const contract = contractRes.rows[0];
    verifyContractAccess(contract, req.user);

    const agentResult = await aiClient.runAgentReview({ contractId: id, categories, posture });
    res.locals.entityId = id;
    return res.status(200).json({ contract_id: id, ...agentResult });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  uploadContract,
  uploadBatchContracts,
  getContracts,
  getContractById,
  streamContractFile,
  getContractFindings,
  reanalyzeContract,
  submitForApproval,
  approveContract,
  rejectContract,
  requestChanges,
  runAsyncPipeline,
  getContractReport,
  exportContractPdfReport,
  streamContractProgress,
  agentReviewContract,
};

