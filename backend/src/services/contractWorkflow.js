const db = require('../config/db');

// Keep PostgreSQL's full timestamp precision when passing revisions between services.
const revision = (column = 'updated_at') => `EXTRACT(EPOCH FROM ${column})::text`;
const nextUpdatedAt = "GREATEST(clock_timestamp(), updated_at + interval '1 microsecond')";

// Allowed status values
const STATUSES = {
  UPLOADED: 'uploaded',
  PROCESSING: 'processing',
  ANALYZED: 'analyzed',
  FAILED: 'failed',
  IN_REVIEW: 'in_review',
  ESCALATED: 'escalated',
  APPROVED: 'approved',
  REJECTED: 'rejected',
};

// Permitted state transitions
const VALID_TRANSITIONS = {
  [STATUSES.UPLOADED]: [STATUSES.PROCESSING, STATUSES.FAILED],
  [STATUSES.PROCESSING]: [STATUSES.ANALYZED, STATUSES.FAILED],
  [STATUSES.ANALYZED]: [STATUSES.IN_REVIEW, STATUSES.ESCALATED, STATUSES.PROCESSING],
  [STATUSES.FAILED]: [STATUSES.PROCESSING],
  [STATUSES.IN_REVIEW]: [STATUSES.ESCALATED, STATUSES.PROCESSING],
  [STATUSES.ESCALATED]: [STATUSES.APPROVED, STATUSES.REJECTED, STATUSES.IN_REVIEW],
  [STATUSES.APPROVED]: [], // Terminal state
  [STATUSES.REJECTED]: [], // Terminal state
};

function canTransition(currentStatus, nextStatus) {
  const allowed = VALID_TRANSITIONS[currentStatus];
  return Boolean(allowed && allowed.includes(nextStatus));
}

async function withTransaction(operation) {
  const client = await db.getClient();
  let releaseError;
  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      releaseError = rollbackError;
    }
    throw err;
  } finally {
    client.release(releaseError);
  }
}

function withLockedContract(contractId, operation) {
  return withTransaction(async (client) => {
    const result = await client.query(
      `SELECT id, organization_id, uploaded_by, title, original_filename, overall_risk_score, template_id, status, file_hash, file_path,
              review_revision::text AS review_revision, ${revision()} AS workflow_revision, analysis_context,
              (SELECT s.partner_id FROM public.submission_signatures s
               JOIN public.evidence_snapshots es ON es.id = s.snapshot_id
               WHERE s.contract_id = contracts.id ORDER BY es.pending_review_revision DESC LIMIT 1) AS assigned_partner_id
       FROM contracts WHERE id = $1 FOR UPDATE`,
      [contractId]
    );
    return operation(client, result.rows[0]);
  });
}

function workflowConflict(code, message) {
  return Object.assign(new Error(message), { status: 409, code });
}

function assertReviewEditable(status) {
  if (status !== STATUSES.ANALYZED && status !== STATUSES.IN_REVIEW) {
    throw workflowConflict('CONTRACT_REVIEW_LOCKED', 'Contract review is closed for edits in its current state');
  }
}

function assertReviewRevision(expected, actual) {
  if (typeof expected !== 'string' || expected !== actual) {
    throw workflowConflict('STALE_REVIEW_REVISION', 'The review has changed. Refresh it before trying again.');
  }
}

async function advanceReviewRevision(client, contractId) {
  const result = await client.query(
    `UPDATE contracts SET review_revision = review_revision + 1, updated_at = ${nextUpdatedAt}
     WHERE id = $1 RETURNING review_revision::text AS review_revision`,
    [contractId]
  );
  return result.rows[0].review_revision;
}

async function transitionLockedContract(client, contract, nextStatus, { failureReason = null, templateId = null } = {}) {
  if (!contract) {
    const err = new Error('Contract not found');
    err.status = 404;
    err.code = 'CONTRACT_NOT_FOUND';
    throw err;
  }

  const { id, status: currentStatus } = contract;

  // Allow idempotent transition to the exact same status
  if (currentStatus === nextStatus) {
    return { id, status: nextStatus, workflow_revision: contract.workflow_revision, review_revision: contract.review_revision };
  }

  if (!canTransition(currentStatus, nextStatus)) {
    throw workflowConflict(
      'INVALID_STATUS_TRANSITION',
      `Illegal contract status transition from '${currentStatus}' to '${nextStatus}'.`
    );
  }

  const updateResult = await client.query(
    `UPDATE contracts
     SET status = $1,
         failure_reason = $2,
         updated_at = ${nextUpdatedAt},
         review_revision = review_revision + 1,
         analysis_ingested_fingerprint = NULL,
         template_id = COALESCE($4, template_id)
     WHERE id = $3
     RETURNING id, title, status, failure_reason, overall_risk_score, updated_at,
               review_revision::text AS review_revision, ${revision()} AS workflow_revision`,
    [nextStatus, failureReason, id, templateId]
  );

  return updateResult.rows[0];
}

function transitionContract(contractId, nextStatus, options) {
  return withLockedContract(contractId, (client, contract) => transitionLockedContract(client, contract, nextStatus, options));
}

module.exports = {
  STATUSES,
  VALID_TRANSITIONS,
  canTransition,
  transitionContract,
  transitionLockedContract,
  withTransaction,
  withLockedContract,
  workflowConflict,
  assertReviewEditable,
  assertReviewRevision,
  advanceReviewRevision,
  revision,
  nextUpdatedAt,
};

