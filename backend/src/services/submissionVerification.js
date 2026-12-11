const { loadCheckpointStore } = require('./checkpointStore');
const { EvidenceError, parseCanonical, requireEvidence, verifyRecords } = require('./evidenceFormat');
const { verifiedContractPdfLength } = require('../utils/verifiedContractPdf');

function snapshotNotFound() {
  return Object.assign(new Error('Submission snapshot not found'), { status: 404, code: 'SNAPSHOT_NOT_FOUND' });
}

function fileFailure(error) {
  if (['UNSAFE_CONTRACT_FILE_PATH', 'FILE_NOT_FOUND_ON_DISK', 'CONTRACT_FILE_INTEGRITY_ERROR'].includes(error.code)) {
    return new EvidenceError(error.message);
  }
  return error;
}

async function readVerification(client, contract, snapshotId, actorId, { requireCheckpoint = false } = {}) {
  const contractId = contract.id;
  async function read() {
    const { rows: [row] } = await client.query('SELECT * FROM public.read_submission_evidence($1,$2,$3)', [contractId, snapshotId, actorId]);
    if (!row) throw snapshotNotFound();
    const eventBytes = row.events.map(event => Buffer.from(event.bytes, 'base64'));
    const submissionIndex = row.events.findIndex(event => event.action === 'review_submitted' && event.revision_after === row.pending_revision);
    const submission = submissionIndex < 0 ? null : parseCanonical(eventBytes[submissionIndex]);
    let registry;
    if (submission?.changes?.signing_proof_sha256 !== undefined) {
      const { rows } = await client.query(`
      SELECT p.*, k.public_key, k.enrolled_at, k.revoked_at FROM public.submission_signatures p
      JOIN public.signing_credentials k ON (k.user_id,k.organization_id,k.fingerprint) =
        (p.signer_id,p.organization_id,p.credential_fingerprint)
      WHERE p.snapshot_id=$1 AND p.contract_id=$2`, [snapshotId, contractId]);
      [registry] = rows;
    }
    return {
      contractId, snapshotId, organizationId: contract.organization_id, snapshotBytes: row.snapshot_bytes,
      snapshotHash: row.snapshot_sha256, draftRevision: row.draft_revision, pendingRevision: row.pending_revision,
      databaseEvents: row.events, decision: row.decision, acknowledgedSequence: row.acknowledged_sequence,
      eventBytes, signingBytes: registry?.proof_bytes, registry,
    };
  }

  let input = await read();
  verifyRecords(input);
  const store = await loadCheckpointStore();
  const receipt = await store.readLatest(contractId);
  // An acknowledged checkpoint can detect a witness rollback, but cannot establish verification.
  requireEvidence(Number(receipt?.payload.sequence ?? 0) >= Number(input.acknowledgedSequence),
    'Independent checkpoint is behind prior publication acknowledgements');
  if (receipt && Number(receipt.payload.sequence) > input.eventBytes.length) input = await read();
  const verified = verifyRecords({ ...input, checkpoint: receipt?.payload });
  if (verified.signed) {
    const { registry } = input;
    const m = verified.signed.manifest;
    requireEvidence(registry.proof_sha256 === verified.submission.changes.signing_proof_sha256 &&
      registry.signer_id === m.associate_id && registry.partner_id === m.partner_id &&
      registry.organization_id === m.organization_id && registry.challenge_id === m.challenge_id &&
      registry.credential_fingerprint === m.credential_sha256 && registry.public_key === verified.signed.public_key &&
      registry.enrolled_at.toISOString() === verified.signed.enrolled_at, 'Registered Associate key binding mismatch');
    verified.signingStatus = {
      status: registry.revoked_at ? 'VERIFIED_HISTORICAL_KEY_REVOKED' : 'VERIFIED_LOCAL_SIGNATURE',
      associate_id: m.associate_id, associate_name: verified.snapshot.submitted_by.name,
      associate_email: verified.snapshot.submitted_by.email || registry.email || null,
      organization_id: m.organization_id, organization_name: m.organization_name, role: m.associate_role, partner_id: m.partner_id,
      credential_sha256: m.credential_sha256, signed_at: verified.signed.authorized_at,
      review_revision: m.pending_revision, snapshot_sha256: m.snapshot_sha256,
      pdf_sha256: m.pdf_sha256, assurance: 'ORGANIZATION_ACCOUNT_EMAIL_OTP_AND_BROWSER_KEY',
      ...(m.responds_to ? { responds_to: m.responds_to } : {}),
    };
  }
  if (requireCheckpoint && verified.result.state !== 'VERIFIED_THROUGH_CHECKPOINT') {
    throw Object.assign(new Error('Wait for the independent checkpoint, then refresh the review'), { status: 409, code: 'CHECKPOINT_PENDING' });
  }
  return { input, verified, receipt };
}

async function verifyPdf(verified) {
  const { artifact, sha256, byte_length: length } = verified.pdf;
  return verifiedContractPdfLength(artifact.filename, sha256, BigInt(length)).catch(error => { throw fileFailure(error); });
}

module.exports = { readVerification, snapshotNotFound, verifyPdf, fileFailure };
