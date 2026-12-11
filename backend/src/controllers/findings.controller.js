const db = require('../config/db');
const aiClient = require('../services/aiClient');
const workflow = require('../services/contractWorkflow');
const { verifyContractAccess } = require('../services/contractAccess');
const { appendContractEvidence, evidenceTextDigest } = require('../services/contractEvidence');

// Helper to enforce multi-tenant organization boundary and role access on findings
async function verifyFindingAccess(findingId, user, connection = db) {
  const result = await connection.query(
    `SELECT f.*, c.organization_id, c.uploaded_by, c.status AS contract_status,
            c.review_revision::text AS review_revision
     FROM findings f
     JOIN contracts c ON f.contract_id = c.id
     WHERE f.id = $1`,
    [findingId]
  );

  const finding = result.rows[0];
  verifyContractAccess(finding, user, 'Finding');
  return finding;
}

function withEditableFinding(findingId, user, expectedRevision, operation) {
  return workflow.withTransaction(async (client) => {
    // Lock the parent first, then read the finding after any competing analysis has committed.
    await client.query(
      'SELECT id FROM contracts WHERE id = (SELECT contract_id FROM findings WHERE id = $1) FOR UPDATE',
      [findingId]
    );
    const finding = await verifyFindingAccess(findingId, user, client);
    workflow.assertReviewEditable(finding.contract_status);
    workflow.assertReviewRevision(expectedRevision, finding.review_revision);
    const { result, action, affected, changes } = await operation(client, finding);
    const review_revision = await workflow.advanceReviewRevision(client, finding.contract_id);
    await appendContractEvidence(client, {
      contractId: finding.contract_id, action, actor: user, before: finding.review_revision, after: review_revision,
      affected: { finding_id: findingId, ...affected }, changes,
    });
    return { result, review_revision };
  });
}

function requireClauseForRewrite(finding) {
  if (finding.analysis_evidence && finding.analysis_evidence.status !== 'CONFIRMED_FINDING') {
    throw workflow.workflowConflict('OPERATIVE_CLAUSE_REQUIRED', 'A coverage or verification item has no confirmed clause to rewrite.');
  }
}

// PATCH /api/findings/:id (Update finding status: accepted / dismissed / open)
async function updateFindingStatus(req, res, next) {
  const { id } = req.params;
  const { status } = req.body;

  try {
    const { result, review_revision } = await withEditableFinding(id, req.user, req.body.review_revision, async (client, finding) => {
      if (finding.analysis_evidence?.status === 'SATISFACTORY_REVIEW') {
        throw workflow.workflowConflict('DISPOSITION_NOT_APPLICABLE', 'Record a comment to qualify a satisfactory check. Finding disposition does not apply.');
      }
      const result = await client.query('UPDATE findings SET status = $1 WHERE id = $2 RETURNING *', [status, id]);
      return { result, action: 'finding_status_changed', changes: { before: finding.status, after: result.rows[0].status } };
    });

    res.locals.entityId = id;
    return res.status(200).json({
      finding: result.rows[0],
      review_revision,
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/findings/:id/comments
async function addComment(req, res, next) {
  const { id } = req.params;
  const { body } = req.body;

  try {
    const { result, review_revision } = await withEditableFinding(id, req.user, req.body.review_revision, async (client) => {
      const result = await client.query(
        `INSERT INTO comments (finding_id, user_id, body, created_at)
         VALUES ($1, $2, $3, NOW()) RETURNING id, finding_id, user_id, body, created_at`,
        [id, req.user.id, body.trim()]
      );
      return {
        result, action: 'finding_comment_added', affected: { comment_id: result.rows[0].id },
        changes: { body_sha256: evidenceTextDigest(result.rows[0].body) },
      };
    });

    res.locals.entityId = result.rows[0].id;
    return res.status(201).json({
      review_revision,
      comment: {
        ...result.rows[0],
        user_name: req.user.name,
        user_role: req.user.role,
      },
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/findings/:id/comments
async function getComments(req, res, next) {
  const { id } = req.params;

  try {
    await verifyFindingAccess(id, req.user);

    const result = await db.query(
      `SELECT c.*, u.name AS user_name, u.role AS user_role
       FROM comments c
       JOIN users u ON c.user_id = u.id
       WHERE c.finding_id = $1
       ORDER BY c.created_at ASC`,
      [id]
    );

    return res.status(200).json({
      comments: result.rows,
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/findings/:id/rewrite
async function regenerateRewrite(req, res, next) {
  const { id } = req.params;
  const { tone = 'neutral' } = req.body;

  try {
    const finding = await verifyFindingAccess(id, req.user);
    requireClauseForRewrite(finding);
    if (finding.analysis_evidence?.method === 'structured_playbook') {
      throw workflow.workflowConflict('PLAYBOOK_REWRITE_UNAVAILABLE', 'Use the recorded playbook language or edit the proposal manually.');
    }
    workflow.assertReviewEditable(finding.contract_status);
    workflow.assertReviewRevision(req.body.review_revision, finding.review_revision);

    const tplRes = await db.query(
      `SELECT CASE WHEN t.id = c.template_id AND (t.organization_id = c.organization_id OR t.organization_id IS NULL)
                   THEN tc.text END AS template_text
       FROM findings f
       JOIN contracts c ON c.id = f.contract_id
       LEFT JOIN template_clauses tc ON f.template_clause_id = tc.id
       LEFT JOIN templates t ON t.id = tc.template_id
       WHERE f.id = $1`,
      [id]
    );
    const templateText = tplRes.rows[0]?.template_text ?? '';

    const aiRes = await aiClient.rewriteClause({
      findingId: id,
      clauseText: finding.analysis_evidence?.source_segments?.map(segment => segment.text).join('\n\n') || finding.text_span,
      clauseType: finding.clause_type,
      templateClauseText: templateText,
      tone,
    });

    const { result, review_revision } = await withEditableFinding(id, req.user, req.body.review_revision, async (client, current) => {
      requireClauseForRewrite(current);
      const result = await client.query(
        `UPDATE findings SET suggested_rewrite = $1,
          original_suggested_rewrite = COALESCE(original_suggested_rewrite, suggested_rewrite)
          WHERE id = $2 RETURNING suggested_rewrite, original_suggested_rewrite`,
        [aiRes.suggested_rewrite, id]
      );
      return {
        result, action: 'finding_rewrite_changed',
        changes: {
          before_sha256: evidenceTextDigest(current.suggested_rewrite), after_sha256: evidenceTextDigest(result.rows[0].suggested_rewrite), tone,
        },
      };
    });

    res.locals.entityId = id;
    return res.status(200).json({
      finding_id: id,
      review_revision,
      suggested_rewrite: aiRes.suggested_rewrite,
      original_suggested_rewrite: result.rows[0].original_suggested_rewrite,
      rationale: aiRes.rationale,
      tone,
    });
  } catch (err) {
    next(err);
  }
}

async function editClause(req, res, next) {
  const { id } = req.params;
  const { replacement_text, review_revision: expectedRevision } = req.body || {};
  try {
    if (typeof replacement_text !== 'string' || Buffer.byteLength(replacement_text, 'utf8') > 16000 ||
        !replacement_text.trim() || replacement_text.includes('\0') ||
        Buffer.from(replacement_text, 'utf8').toString('utf8') !== replacement_text) {
      return res.status(400).json({ error: { code: 'INVALID_REPLACEMENT_CLAUSE',
        message: 'Enter a nonempty replacement clause of at most 16,000 UTF-8 bytes.' } });
    }
    const { result, review_revision } = await withEditableFinding(id, req.user, expectedRevision, async (client, finding) => {
      requireClauseForRewrite(finding);
      const editRevision = (BigInt(finding.review_revision) + 1n).toString();
      const result = await client.query(`
        UPDATE public.findings SET associate_replacement = $1, associate_edited_by = $2,
          associate_edited_at = clock_timestamp(), associate_edit_revision = $3
        WHERE id = $4 RETURNING associate_replacement, associate_edited_by,
          associate_edited_at, associate_edit_revision::text AS associate_edit_revision`,
      [replacement_text, req.user.id, editRevision, id]);
      return {
        result, action: 'finding_rewrite_changed',
        changes: {
          source: 'associate_manual',
          before_sha256: evidenceTextDigest(finding.associate_replacement ?? finding.suggested_rewrite),
          after_sha256: evidenceTextDigest(result.rows[0].associate_replacement),
          ai_suggestion_sha256: evidenceTextDigest(finding.suggested_rewrite),
        },
      };
    });
    res.locals.entityId = id;
    return res.json({ finding_id: id, review_revision, ...result.rows[0], associate_editor_name: req.user.name });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  updateFindingStatus,
  addComment,
  getComments,
  regenerateRewrite,
  editClause,
};
