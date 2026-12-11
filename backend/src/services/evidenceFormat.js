const { createHash } = require('node:crypto');
const { verifyAssociateProof } = require('./associateProof');

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const MAX_EVENTS = 8192;
const MAX_PDF = 100 * 1024 * 1024;
const MAX_METADATA = 16 * 1024 * 1024;
const EVENT_ACTIONS = new Set(['evidence_baseline', 'contract_uploaded', 'analysis_published', 'finding_status_changed',
  'finding_rewrite_changed', 'finding_comment_added', 'review_submitted', 'partner_decision']);

class EvidenceError extends Error {
  constructor(message, state = 'MISMATCH') { super(message); this.state = state; }
}

function requireEvidence(value, message) {
  if (!value) throw new EvidenceError(message);
}

function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!value || typeof value !== 'object') throw new EvidenceError('Unsupported canonical value');
  const keys = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function parseCanonical(bytes) {
  try {
    const value = JSON.parse(bytes.toString('utf8'));
    requireEvidence(Buffer.from(canonical(value)).equals(bytes), 'Non-canonical evidence record');
    return value;
  } catch (err) {
    if (err instanceof EvidenceError) throw err;
    throw new EvidenceError('Malformed evidence record');
  }
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const revision = (value) => typeof value === 'string' && value.length <= 19 && DECIMAL.test(value);

function verifyRecords({ contractId, organizationId, snapshotId, snapshotBytes, snapshotHash, draftRevision, pendingRevision,
  eventBytes, databaseEvents, decision, checkpoint, signingBytes }) {
  requireEvidence(UUID.test(contractId) && UUID.test(snapshotId) && (organizationId === null || UUID.test(organizationId)), 'Invalid evidence scope');
  requireEvidence(SHA.test(snapshotHash) && sha256(snapshotBytes) === snapshotHash, 'Snapshot digest mismatch');
  const snapshot = parseCanonical(snapshotBytes);
  requireEvidence(snapshot?.format === 'clausify.submission.snapshot.v1' && snapshot.contract?.id === contractId &&
    snapshot.contract.organization_id === organizationId && snapshot.draft_revision === draftRevision &&
    snapshot.pending_review_revision === pendingRevision && revision(draftRevision) && revision(pendingRevision) &&
    BigInt(draftRevision) + 1n === BigInt(pendingRevision) && Array.isArray(snapshot.findings), 'Snapshot scope or revision mismatch');
  const pdf = snapshot.original_pdf;
  requireEvidence(SHA.test(pdf?.sha256) && revision(pdf?.byte_length) && Number(pdf.byte_length) >= 5 &&
    typeof pdf.artifact?.filename === 'string' &&
    pdf.artifact?.storage === 'clausify.upload_root.v1' && /^[a-z0-9_-][a-z0-9_.-]*\.pdf$/i.test(pdf.artifact.filename) &&
    !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])\./i.test(pdf.artifact.filename), 'Invalid original PDF reference');
  if (Number(pdf.byte_length) > MAX_PDF) throw new EvidenceError('Original PDF exceeds verification budget', 'UNAVAILABLE');
  const provenance = snapshot.analysis;
  requireEvidence(provenance?.coverage === 'not_recorded' ||
    (provenance?.coverage === 'recorded' && revision(provenance.event_sequence)), 'Invalid analysis provenance');
  requireEvidence(eventBytes.length > 0 && eventBytes.length <= MAX_EVENTS, 'Missing or excessive chain events');
  const hashes = [];
  let previous = null;
  let lastRevision = -1n;
  let submission;
  let decisionEvent;
  let precedingDecision;
  const manualEdits = new Map();
  let analysisBound = provenance.coverage === 'not_recorded';
  for (const [index, bytes] of eventBytes.entries()) {
    const event = parseCanonical(bytes);
    const hash = sha256(bytes);
    const sequence = String(index + 1);
    requireEvidence(event?.format === 'clausify.evidence.event.v1' && EVENT_ACTIONS.has(event.action) &&
      event.contract_id === contractId && event.organization_id === organizationId && event.sequence === sequence &&
      event.previous_hash === previous && revision(event.revision_after) && BigInt(event.revision_after) > lastRevision &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(event.recorded_at) &&
      (index === 0 ? event.revision_before === null && ['evidence_baseline', 'contract_uploaded'].includes(event.action)
        : !['evidence_baseline', 'contract_uploaded'].includes(event.action) && revision(event.revision_before) &&
          BigInt(event.revision_before) >= lastRevision && BigInt(event.revision_before) + 1n === BigInt(event.revision_after)),
    'Broken event chain or revision');
    if (databaseEvents) {
      const row = databaseEvents[index];
      requireEvidence(row.sequence === sequence && row.hash === hash && row.previous_hash === previous &&
        row.organization_id === organizationId && row.action === event.action && row.revision_before === event.revision_before &&
        row.revision_after === event.revision_after, 'Database event metadata or digest mismatch');
    }
    if (provenance.coverage === 'recorded' && sequence === provenance.event_sequence) {
      requireEvidence(event.action === 'analysis_published' && hash === provenance.event_sha256 &&
        BigInt(event.revision_after) <= BigInt(draftRevision) && event.affected?.template_id === snapshot.benchmark?.id &&
        typeof event.changes?.pdf_sha256 === 'string' && event.changes.pdf_sha256.toLowerCase() === pdf.sha256 &&
        canonical(event.changes) === canonical(provenance.publication), 'Analysis publication binding mismatch');
      analysisBound = true;
    }
    if (event.action === 'review_submitted' && (event.affected?.snapshot_id === snapshotId || event.revision_after === pendingRevision)) {
      requireEvidence(!submission && event.affected?.snapshot_id === snapshotId && event.changes?.snapshot_sha256 === snapshotHash &&
        typeof event.changes?.recorded_pdf_sha256 === 'string' && event.changes.recorded_pdf_sha256.toLowerCase() === pdf.sha256 &&
        event.revision_before === draftRevision && event.revision_after === pendingRevision &&
        event.actor?.id === snapshot.submitted_by?.id, 'Submission event binding mismatch');
      submission = event;
    }
    if (!submission && event.action === 'finding_rewrite_changed' && event.changes?.source === 'associate_manual') {
      manualEdits.set(event.affected?.finding_id, event);
    }
    if (event.action === 'partner_decision' && !submission) precedingDecision = event;
    if (event.action === 'partner_decision' && (event.affected?.snapshot_id === snapshotId || event.revision_before === pendingRevision)) {
      requireEvidence(!decisionEvent && decision && event.affected?.snapshot_id === snapshotId &&
        event.affected?.approval_id === decision.id && event.changes?.snapshot_sha256 === snapshotHash &&
        event.revision_before === pendingRevision && event.actor?.id === decision.decided_by && event.actor?.role === 'partner' &&
        decision.snapshot_id === snapshotId && decision.contract_id === contractId && UUID.test(decision.id) &&
        Object.keys(decision).length === 6 &&
        ['approved', 'rejected', 'changes_requested'].includes(decision.decision) && event.changes?.decision === decision.decision &&
        (decision.note === null || typeof decision.note === 'string') &&
        event.changes?.note_sha256 === (decision.note === null ? null : sha256(Buffer.from(decision.note))), 'Decision evidence binding mismatch');
      decisionEvent = event;
    }
    previous = hash;
    hashes.push(hash);
    lastRevision = BigInt(event.revision_after);
  }
  requireEvidence(analysisBound && submission && Boolean(decision) === Boolean(decisionEvent), 'Missing linked analysis, submission, or decision evidence');
  for (const finding of snapshot.findings) {
    if (finding.associate_replacement == null) continue;
    const edit = manualEdits.get(finding.id);
    requireEvidence(typeof finding.associate_replacement === 'string' && edit?.actor?.role === 'associate' &&
      edit.actor.id === finding.associate_edited_by && edit.revision_after === finding.associate_edit_revision &&
      edit.changes.after_sha256 === sha256(Buffer.from(finding.associate_replacement)),
    'Associate-edited replacement does not match the recorded edit');
  }
  const proofHash = submission.changes?.signing_proof_sha256;
  const respondsTo = submission.affected?.responds_to;
  let signed = null;
  if (proofHash !== undefined || signingBytes || respondsTo !== undefined) {
    signed = verifyAssociateProof(signingBytes, {
      proofHash, contractId, organizationId, associateId: snapshot.submitted_by.id,
      draftRevision, pendingRevision, snapshotHash, pdfHash: pdf.sha256, signedAt: submission.recorded_at,
    }, { UUID, SHA, canonical, parseCanonical, requireEvidence, sha256 });
    requireEvidence(submission.actor.role === 'associate' && snapshot.submitted_by.role === 'associate' &&
      submission.actor.organization_id === organizationId && snapshot.submitted_by.organization_id === organizationId &&
      (!decision || decision.decided_by === signed.manifest.partner_id), 'Associate or Partner identity binding mismatch');
    if (respondsTo !== undefined || signed.manifest.responds_to !== undefined) {
      requireEvidence(respondsTo && UUID.test(respondsTo.approval_id) && UUID.test(respondsTo.snapshot_id) &&
        precedingDecision?.changes?.decision === 'changes_requested' &&
        precedingDecision.affected?.approval_id === respondsTo.approval_id &&
        precedingDecision.affected?.snapshot_id === respondsTo.snapshot_id &&
        canonical(respondsTo) === canonical(signed.manifest.responds_to ?? null), 'Preceding Request Changes decision binding mismatch');
    }
    if (decision && decision.decision !== 'changes_requested') {
      requireEvidence(SHA.test(decisionEvent.changes.final_report_sha256), 'Final report digest missing from decision evidence');
      if (['2.0', '2.1'].includes(decisionEvent.changes.final_report_version)) {
        const { materialFindings } = require('./finalReviewPolicy');
        const ids = decision.decision === 'approved' ? materialFindings(snapshot.findings).map(finding => finding.id) : [];
        const acknowledgment = decisionEvent.changes.material_risk_acknowledgment;
        requireEvidence(ids.length ? Boolean(decision.note?.trim()) && acknowledgment?.policy === 'high-or-source-review.v1' &&
          canonical(acknowledgment.finding_ids ?? null) === canonical(ids) : acknowledgment === undefined,
        'Material findings acknowledgment does not match the signed submission');
      }
    }
  }
  if (checkpoint) requireEvidence(checkpoint.stream_id === contractId && Number(checkpoint.sequence) <= hashes.length &&
    hashes[Number(checkpoint.sequence) - 1] === checkpoint.chain_head, 'Witnessed chain was rewritten or truncated');
  return { pdf, snapshot, submission, decisionEvent, signed,
    result: { state: checkpoint && Number(checkpoint.sequence) === hashes.length ? 'VERIFIED_THROUGH_CHECKPOINT' : 'PENDING_CHECKPOINT',
    stream_id: contractId, snapshot_id: snapshotId, chain_sequence: String(hashes.length), chain_head: previous,
    checkpoint_sequence: checkpoint?.sequence ?? null } };
}

module.exports = { UUID, SHA, DECIMAL, MAX_EVENTS, MAX_PDF, MAX_METADATA, EvidenceError, requireEvidence,
  canonical, parseCanonical, sha256, verifyRecords };
