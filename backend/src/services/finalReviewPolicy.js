const { parseCanonical, requireEvidence, sha256 } = require('./evidenceFormat');

function sourceReviewRequired(finding) {
  const state = finding.analysis_evidence?.status;
  if (state) return state === 'SOURCE_REVIEW_REQUIRED';
  const quote = String(finding.text_span || '');
  const reason = String(finding.reason || '');
  return finding.verified === false || !quote.trim() || quote.trim().split(/\s+/).length < 6 ||
    /\bclause not present in contract\b/i.test(quote) ||
    (finding.clause_type === 'payment_terms' &&
      ((/\b(?:net[- ]?30|thirty|30)\b/i.test(reason) && !/\b(?:net[- ]?30|thirty|30)\b/i.test(quote)) ||
      (/\b(?:interest|late fee)\b/i.test(reason) && !/\b(?:interest|late fee)\b/i.test(quote)))) ||
    (finding.clause_type === 'ip_ownership' && /\bcustomer\s+(?:owns?|retains?|shall own)\b/i.test(reason) &&
      /\b(?:vendor|supplier|provider)\s+(?:owns?|retains?|shall own)\b/i.test(quote));
}

function materialFindings(findings) {
  return findings.flatMap((finding, index) => {
    const sourceReview = sourceReviewRequired(finding);
    if (!sourceReview && finding.risk_level !== 'HIGH') return [];
    return [{ id: finding.id, number: index + 1, category: finding.template_clause_title || finding.clause_type,
      severity: finding.risk_level, disposition: finding.status, source_review_required: sourceReview }];
  });
}

async function loadReviewHistory(client, input, organizationId) {
  const history = input.eventBytes.map(parseCanonical);
  const decisions = history.filter(event => event.action === 'partner_decision');
  if (!decisions.length) return history;
  const { rows } = await client.query(`
    SELECT a.id, a.evidence_snapshot_id, a.decided_by, a.decision, a.note,
      to_char(a.decided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS decided_at
    FROM public.approvals a JOIN public.contracts c ON c.id=a.contract_id
    WHERE c.id=$1 AND c.organization_id IS NOT DISTINCT FROM $2::uuid AND a.id=ANY($3::uuid[])`,
  [input.contractId, organizationId, decisions.map(event => event.affected.approval_id)]);
  const byId = new Map(rows.map(row => [row.id, row]));
  for (const event of decisions) {
    const decision = byId.get(event.affected.approval_id);
    requireEvidence(decision && decision.evidence_snapshot_id === event.affected.snapshot_id &&
      decision.decided_by === event.actor.id && decision.decision === event.changes.decision &&
      (event.changes.decided_at == null || decision.decided_at === event.changes.decided_at) &&
      (decision.note == null ? null : sha256(Buffer.from(decision.note))) === event.changes.note_sha256,
    'Historical decision does not match witnessed evidence');
    // Names and decision times are authoritative only when included in the witnessed event.
    event.historyNote = decision.note;
  }
  return history;
}

module.exports = { materialFindings, loadReviewHistory, sourceReviewRequired };
