const { PDFDocument, PDFName } = require('pdf-lib');
const { createFinalReport, finalReportMetadata } = require('../src/services/finalReviewReport');
const { loadReviewHistory, materialFindings } = require('../src/services/finalReviewPolicy');
const { canonical, sha256 } = require('../src/services/evidenceFormat');

const when = '2026-01-01T12:05:00.000000Z';
const base = {
  snapshot: { contract: { id: 'sample-contract', title: 'Illustrative agreement — Zürich & partners', organization_id: 'sample-organization',
    original_filename: 'review.pdf', page_count: '22', overall_risk_score: '55' },
  pending_review_revision: '19', analysis: { publication: { provider: 'mock', risk_band: 'MEDIUM', quality_policy: 'grounded-clauses.v1' } } },
  pdf: { sha256: 'a'.repeat(64) },
  signingStatus: { associate_name: 'Associate', associate_id: 'test-associate', organization_name: 'Dossier testing',
    status: 'VERIFIED_LOCAL_SIGNATURE', snapshot_sha256: 'b'.repeat(64), signed_at: when, credential_sha256: 'c'.repeat(64) },
  result: { snapshot_id: 'sample-snapshot', stream_id: 'sample-contract', state: 'VERIFIED_THROUGH_CHECKPOINT', checkpoint_sequence: '7', chain_head: 'd'.repeat(64) },
};
const decision = { approvalId: 'test-decision', partner: { id: 'test-partner', name: 'Partner' }, decidedAt: when, finalRevision: '20',
  sequence: '8', note: 'Record the residual risk for negotiation.',
  history: [{ action: 'review_submitted', sequence: '4', recorded_at: when, revision_after: '14', affected: { snapshot_id: 'previous-snapshot' } },
    { action: 'partner_decision', sequence: '5', recorded_at: when, revision_after: '15', affected: { approval_id: 'earlier-decision' },
      changes: { decision: 'changes_requested' }, historyNote: 'Please retain a written record of the agreed notice window.' }] };

function fixture(n, lengthy = false) {
  return { ...base, snapshot: { ...base.snapshot, findings: Array.from({ length: n }, (_, i) => ({
    id: 'finding-' + i, clause_type: i % 2 ? 'payment_terms' : 'liability', page: String(i + 1),
    risk_level: ['HIGH', 'MEDIUM', 'LOW'][i % 3], status: ['open', 'accepted', 'dismissed'][i % 3],
    text_span: 'The parties retain all available remedies for losses caused by negligence.\nThis obligation survives termination.' +
      (lengthy && i === 0 ? '\n' + 'The quoted source continues on a separate extracted line of the agreement. '.repeat(240) : ''),
    reason: 'The record preserves remedies. Confirm that the proposal matches the business decision.',
    suggested_rewrite: i === 0 ? 'Standard benchmark clause recommended' : 'Each party shall retain the remedies set out under this agreement.',
    verified: i !== 2, source: 'rule', associate_replacement: i === 2 ? 'The supplier shall provide a written response within seven calendar days.' : null,
    comments: i === 0 ? [{ user_name: 'Reviewer', created_at: when,
      body: lengthy ? 'Review note concerning the notice period and Zürich records. '.repeat(300) : 'Confirm the remedy survives.' }] : [],
  })) } };
}

test('short rejected and long approved dossiers retain metadata, outlines, TOC and bounded layout', async () => {
  const short = await createFinalReport(fixture(1), { ...decision, decision: 'rejected' });
  const large = await createFinalReport(fixture(24, true), { ...decision, decision: 'approved', exceptions: ['finding-0', 'finding-2'] });
  const read = await Promise.all([short, large].map(bytes => PDFDocument.load(bytes)));
  expect(read[0].getPageCount()).toBeGreaterThanOrEqual(3);
  expect(read[0].getPageCount()).toBeLessThan(10);
  expect(read[1].getPageCount()).toBeGreaterThan(read[0].getPageCount() + 8);
  expect(read[1].getPageCount()).toBeLessThan(40);
  for (const doc of read) {
    expect(doc.getTitle()).toContain('Zürich');
    expect(doc.getSubject()).toContain('Confidential');
    expect(doc.catalog.has(PDFName.of('Outlines'))).toBe(true);
    expect(doc.getPages()[1].node.has(PDFName.of('Annots'))).toBe(true);
    for (const page of doc.getPages()) expect(page.getWidth()).toBeCloseTo(595.28, 1);
  }
});

test('dossier renders the analysis-bound playbook and both source pages from a synthetic snapshot', async () => {
  const input = structuredClone(fixture(1));
  const finding = input.snapshot.findings[0];
  input.snapshot.analysis.publication.context = {
    playbook: { name: 'Technology Consulting & IP Protection (India)', id: 'published-template-id', version: '1', jurisdiction: 'India' },
  };
  input.snapshot.benchmark = { name_at_submission: 'Different catalogue title', id: 'older-template-id' };
  finding.analysis_evidence = { method: 'structured_playbook', status: 'CONFIRMED_FINDING', clause_number: '8',
    source_segments: [{ page: '2', text: 'Consultant commissions a technical report.' }, { page: '3', text: 'The client receives revocable access.' }] };
  const renderer = jest.spyOn(require('pdfkit').prototype, 'text');
  try {
    await createFinalReport(input, { ...decision, decision: 'rejected' });
    const visibleText = renderer.mock.calls.map(([value]) => String(value));
    expect(visibleText).toContain('Technology Consulting & IP Protection (India) / 1');
    expect(visibleText).toContain('published-template-id / India');
    expect(visibleText).toContain('Source excerpt — PDF page 2');
    expect(visibleText).toContain('Source excerpt — PDF page 3');
    expect(visibleText).toContain('The client receives revocable access.');
  } finally {
    renderer.mockRestore();
  }
});

test.each([['approved', 'approval'], ['rejected', 'rejection']])('dossier records the correct %s outcome and exact reason', async (outcome, wording) => {
  const input = structuredClone(fixture(1));
  if (outcome === 'approved') {
    input.snapshot.findings[0].risk_level = null;
    input.snapshot.findings[0].analysis_evidence = { status: 'SATISFACTORY_REVIEW' };
    input.snapshot.contract.overall_risk_score = null;
  }
  const renderer = jest.spyOn(require('pdfkit').prototype, 'text');
  try {
    const note = 'Reason recorded in full for the frozen review.';
    await createFinalReport(input, { ...decision, note, decision: outcome });
    const lines = renderer.mock.calls.map(([value]) => String(value));
    expect(lines).toContain(`Internal workflow ${wording}`);
    expect(lines).toContain('Decision scope');
    expect(lines).not.toContain('Approval scope');
    expect(lines).toContain(note);
    expect(lines.find(value => value.startsWith('E8 / '))).toContain(`/ ${wording} `);
    if (outcome === 'approved') expect(lines.some(value => value.includes('recorded 1 satisfactory checks'))).toBe(true);
  } finally {
    renderer.mockRestore();
  }
});

test('earlier feedback requires a scoped approval row that matches witnessed contents', async () => {
  const event = { action: 'partner_decision', affected: { approval_id: 'prior', snapshot_id: 'snapshot' }, actor: { id: 'partner' },
    changes: { decision: 'changes_requested', note_sha256: sha256(Buffer.from('Exact feedback')) } };
  const input = { contractId: 'contract', eventBytes: [Buffer.from(canonical(event))] };
  const row = { id: 'prior', evidence_snapshot_id: 'snapshot', decided_by: 'partner', decision: 'changes_requested', note: 'Exact feedback' };
  const client = { query: jest.fn().mockResolvedValue({ rows: [row] }) };
  await expect(loadReviewHistory(client, input, 'tenant')).resolves.toMatchObject([{ historyNote: 'Exact feedback' }]);
  expect(client.query.mock.calls[0][1]).toEqual(['contract', 'tenant', ['prior']]);
  row.note = 'Rewritten feedback';
  await expect(loadReviewHistory(client, input, 'tenant')).rejects.toThrow('does not match witnessed evidence');
});

test('material risk enforcement includes unsupported legacy claims and leaves legacy PDF metadata intact', () => {
  const low = { id: 'pay', verified: true, clause_type: 'payment_terms', risk_level: 'LOW', text_span: 'Invoices must be paid within Net 10.', reason: 'Standard Net 30 and interest.' };
  expect(materialFindings([low])).toMatchObject([{ id: 'pay', source_review_required: true }]);
  expect(finalReportMetadata({ recorded_at: when, changes: { final_report_sha256: 'd'.repeat(64) } })).toEqual({
    version: '1.0', historical: true, issued_at: when,
  });
});
