let mockBatchFiles;
jest.mock('../src/config/db', () => ({ query: jest.fn(), getClient: jest.fn() }));
jest.mock('../src/config/env', () => ({ jwtSecret: 'workflow-integrity-test-key' }));
jest.mock('../src/utils/fileValidator', () => ({
  upload: {
    single: () => (req, res, next) => next(),
    array: () => (req, res, next) => { req.files = mockBatchFiles; next(); },
  },
  validatePdfMagicBytes: jest.fn(() => true),
  computeFileSha256: jest.fn(async (filePath) => filePath),
}));
jest.mock('../src/services/aiClient', () => ({
  ingestContract: jest.fn(), analyzeContract: jest.fn(), rewriteClause: jest.fn(),
}));
jest.mock('../src/services/pipelineQueue', () => ({ enqueue: jest.fn() }));
jest.mock('../src/utils/verifiedContractPdf', () => ({ verifiedContractPdfLength: jest.fn() }));
jest.mock('../src/services/associateSigning', () => ({
  reserveChallenge: jest.fn(), finalizeSignature: jest.fn(), pdfLength: jest.fn(), assertEvidenceBudget: jest.fn(),
}));
jest.mock('../src/services/submissionVerification', () => ({
  readVerification: jest.fn(), verifyPdf: jest.fn(),
}));
jest.mock('../src/services/reviewMail', () => ({ enqueueNotice: jest.fn() }));
jest.mock('../src/services/finalReviewReport', () => ({ createFinalReport: jest.fn() }));

const express = require('express');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const db = require('../src/config/db');
const { jwtSecret } = require('../src/config/env');
const ai = require('../src/services/aiClient');
const queue = require('../src/services/pipelineQueue');
const progress = require('../src/services/progressTracker');
const { runAsyncPipeline } = require('../src/controllers/contracts.controller');
const contractRoutes = require('../src/routes/contracts.routes');
const findingRoutes = require('../src/routes/findings.routes');
const errorHandler = require('../src/middleware/errorHandler');
const { resolveAnalysisTemplate } = require('../src/services/analysisTemplate');
const { verifiedContractPdfLength } = require('../src/utils/verifiedContractPdf');

const app = express();
app.use(express.json());
app.use('/api/contracts', contractRoutes);
app.use('/api/findings', findingRoutes);
app.use(errorHandler);

const contractId = '1e27bb49-67a8-4d65-a2f2-6fb779efaf11';
const findingId = '2e27bb49-67a8-4d65-a2f2-6fb779efaf11';
const templateId = '3e27bb49-67a8-4d65-a2f2-6fb779efaf11';
const associate = { id: 'associate', role: 'associate', organization_id: 'org', is_active: true };
const partner = { id: 'partner', role: 'partner', organization_id: 'org', is_active: true };
const initialRevision = '10';
const initialRun = '1000000000.000001';

function api(method, url, user = associate) {
  return request(app)[method](`/api${url}`).set('Authorization', `Bearer ${jwt.sign({ sub: user.id }, jwtSecret)}`);
}

function decide(action, reviewRevision = initialRevision) {
  return api('post', `/contracts/${contractId}/${action}`, partner).send({
    note: 'Partner note', review_revision: reviewRevision,
    snapshot_id: reviewRevision === initialRevision ? 'initial-snapshot' : `snapshot-${reviewRevision}`,
  });
}

function mockWorkflow(status) {
  const data = {
    contract: { id: contractId, status, review_revision: initialRevision, workflow_revision: initialRun, organization_id: 'org', uploaded_by: associate.id, file_path: 'test.pdf', file_hash: 'a'.repeat(64), template_id: null },
    finding: { id: findingId, contract_id: contractId, status: 'open', suggested_rewrite: 'Original suggestion' },
    approvals: [], comments: [], evidence: [], snapshots: [],
  };
  if (status === 'escalated') data.snapshots.push({ snapshot_id: 'initial-snapshot', snapshot_sha256: 'existing-hash', pending: initialRevision });
  const events = [];
  let lockTail = Promise.resolve();
  let revisionCounter = 1;
  const hooks = {};

  db.query.mockImplementation(async (sql, [first, second, third] = []) => {
    if (sql.includes('FROM users')) return { rows: [hooks.user || (first === associate.id ? associate : partner)] };
    if (sql.includes('FROM comments')) return { rows: [] };
    if (sql.includes('AS template_text')) return { rows: [] };
    if (sql.includes('JOIN contracts c')) return readFinding(data);
    if (sql.includes("SET status = 'failed'")) {
      expect(sql).toContain("AND status = 'processing' AND EXTRACT(EPOCH FROM updated_at)::text = $3");
      expect(second).toBe(contractId);
      if (data.contract.status !== 'processing' || data.contract.workflow_revision !== third) return { rowCount: 0 };
      data.contract.status = 'failed';
      data.contract.failure_reason = first;
      return { rowCount: 1 };
    }
    throw new Error(`Unexpected pool query: ${sql}`);
  });

  function readFinding(state) {
    const { status: contract_status, organization_id, uploaded_by, review_revision } = state.contract;
    return { rows: [{ ...state.finding, contract_status, organization_id, uploaded_by, review_revision }] };
  }

  db.getClient.mockImplementation(async () => {
    let pending;
    let unlock;
    let finished = false;
    return {
      release: jest.fn(() => expect(finished).toBe(true)),
      query: async (sql, params) => {
        if (sql === 'BEGIN') return;
        if (sql.includes('FOR UPDATE')) {
          const previousLock = lockTail;
          lockTail = new Promise((resolve) => { unlock = resolve; });
          await previousLock;
          pending = structuredClone(data);
          return { rows: [structuredClone(pending.contract)] };
        }
        if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          if (sql === 'COMMIT') Object.assign(data, pending);
          events.push(sql);
          finished = true;
          unlock?.();
          return;
        }
        expect(pending).toBeDefined();
        if (sql.includes('JOIN contracts c')) return readFinding(pending);
        if (sql.includes('FROM findings f')) return { rows: [pending.finding] };
        if (sql.includes('AS has_edits')) return { rows: [{ has_edits: pending.finding.associate_replacement != null }] };
        if (sql.includes('FROM templates')) return { rows: [{ id: templateId }] };
        if (sql.includes('SET review_revision = review_revision + 1')) {
          pending.contract.review_revision = String(Number(pending.contract.review_revision) + 1);
          return { rows: [{ review_revision: pending.contract.review_revision }] };
        }
        if (sql.includes('UPDATE contracts')) {
          const [nextStatus, failureReason, id, nextTemplate] = params;
          expect(id).toBe(contractId);
          pending.contract.status = nextStatus;
          pending.contract.review_revision = String(Number(pending.contract.review_revision) + 1);
          pending.contract.failure_reason = failureReason;
          pending.contract.workflow_revision = `1000000000.${String(++revisionCounter).padStart(6, '0')}`;
          pending.contract.template_id = nextTemplate || pending.contract.template_id;
          return { rows: [{ ...pending.contract }] };
        }
        if (sql.includes('INSERT INTO approvals')) {
          await hooks.insertApproval?.();
          const approval = { id: `approval-${pending.approvals.length + 1}`, decision: params[2], note: params[3], evidence_snapshot_id: params[4] };
          pending.approvals.push(approval);
          return { rows: [approval] };
        }
        if (sql.includes('INSERT INTO public.final_review_reports')) return { rows: [] };
        if (sql.includes('freeze_contract_submission')) {
          await hooks.freezeSnapshot?.();
          const [id, actor, draft, revision, hash, length] = params;
          expect([id, actor, revision]).toEqual([contractId, associate.id, pending.contract.review_revision]);
          const frozen = { snapshot_id: `snapshot-${revision}`, snapshot_sha256: `hash-${revision}`, draft, pending: revision,
            payload: { contract: { overall_risk_score: '20', title: 'Frozen title' }, findings: [{ ...pending.finding, page: '1', comments: pending.comments }],
              original_pdf: { hash, length } } };
          pending.snapshots.push(structuredClone(frozen));
          return { rows: [frozen] };
        }
        if (sql.includes('read_pending_submission')) {
          await hooks.readSnapshot?.();
          expect(params[0]).toBe(contractId);
          return { rows: pending.snapshots.filter((snapshot) => snapshot.pending === params[2]) };
        }
        if (sql.includes('record_contract_evidence')) {
          await hooks.appendEvidence?.();
          const [id, action, actor, role, organization, before, after, affected, changes] = params;
          pending.evidence.push({ id, action, actor, role, organization, before, after, affected: JSON.parse(affected), changes: JSON.parse(changes) });
          return { rows: [] };
        }
        if (sql.includes('SET suggested_rewrite')) {
          pending.finding.original_suggested_rewrite ??= pending.finding.suggested_rewrite;
          pending.finding.suggested_rewrite = params[0];
          return { rows: [pending.finding] };
        }
        if (sql.includes('SET associate_replacement')) {
          const [associate_replacement, associate_edited_by, associate_edit_revision, id] = params;
          expect(id).toBe(findingId);
          const edit = { associate_replacement, associate_edited_by, associate_edit_revision,
            associate_edited_at: '2026-01-02T00:00:00.000Z' };
          Object.assign(pending.finding, edit);
          return { rows: [edit] };
        }
        if (sql.includes('UPDATE findings')) {
          pending.finding.status = params[0];
          return { rows: [pending.finding] };
        }
        if (sql.includes('INSERT INTO comments')) {
          const comment = { id: 'comment', body: params[2] };
          pending.comments.push(comment);
          return { rows: [comment] };
        }
        throw new Error(`Unexpected transaction query: ${sql}`);
      },
    };
  });
  return { data, events, hooks };
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  progress.clear();
  mockBatchFiles = [];
  queue.enqueue.mockResolvedValue();
  verifiedContractPdfLength.mockResolvedValue('42');
  const signing = require('../src/services/associateSigning');
  signing.reserveChallenge.mockResolvedValue({});
  signing.finalizeSignature.mockResolvedValue({ digest: 'proof-digest', partnerId: partner.id });
  signing.pdfLength.mockImplementation(verifiedContractPdfLength);
  require('../src/services/submissionVerification').readVerification.mockResolvedValue({
    input: { eventBytes: [] },
    verified: { snapshot: { findings: [] }, signingStatus: { status: 'VERIFIED_LOCAL_SIGNATURE', partner_id: partner.id, associate_id: associate.id } },
  });
  require('../src/services/finalReviewReport').createFinalReport.mockResolvedValue(Buffer.from('%PDF-test'));
  require('../src/services/finalReviewReport').VERSION = '2.0';
  require('../src/utils/fileValidator').validatePdfMagicBytes.mockReturnValue(true);
  require('../src/utils/fileValidator').computeFileSha256.mockImplementation(async (filePath) => filePath);
});

afterEach(() => jest.restoreAllMocks());

test.each(['escalated', 'approved', 'rejected', 'processing'])('blocks finding writes while the contract is %s', async (status) => {
  const { data } = mockWorkflow(status);
  const responses = await Promise.all([
    api('patch', `/findings/${findingId}`).send({ status: 'accepted' }),
    api('post', `/findings/${findingId}/comments`).send({ body: 'New comment' }),
    api('post', `/findings/${findingId}/rewrite`).send({ tone: 'firm' }),
  ]);
  for (const response of responses) {
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('CONTRACT_REVIEW_LOCKED');
  }
  expect(data.finding).toMatchObject({ status: 'open', suggested_rewrite: 'Original suggestion' });
  expect(data.comments).toHaveLength(0);
  expect(ai.rewriteClause).not.toHaveBeenCalled();
});

test('Request Changes reopens all review mutations and a new escalation gets its own decision', async () => {
  const { data } = mockWorkflow('escalated');
  ai.rewriteClause.mockResolvedValue({ suggested_rewrite: 'Updated suggestion' });
  expect((await decide('request-changes')).body.contract.status).toBe('in_review');
  expect((await decide('request-changes')).status).toBe(409);

  expect((await api('patch', `/findings/${findingId}`).send({ status: 'accepted', review_revision: data.contract.review_revision })).status).toBe(200);
  expect((await api('post', `/findings/${findingId}/comments`).send({ body: 'Revised', review_revision: data.contract.review_revision })).status).toBe(201);
  expect((await api('post', `/findings/${findingId}/rewrite`).send({ tone: 'firm', review_revision: data.contract.review_revision })).status).toBe(200);
  expect(data.finding).toMatchObject({ status: 'accepted', suggested_rewrite: 'Updated suggestion' });

  const submission = await api('post', `/contracts/${contractId}/submit`).send({ review_revision: data.contract.review_revision });
  const nextRevision = submission.body.contract.review_revision;
  expect(nextRevision).not.toBe(initialRevision);
  expect((await decide('request-changes')).status).toBe(409);
  expect((await decide('approve', nextRevision)).status).toBe(200);
  expect(data.approvals.map(({ decision }) => decision)).toEqual(['changes_requested', 'approved']);
  expect(data.approvals.map(({ evidence_snapshot_id }) => evidence_snapshot_id)).toEqual(['initial-snapshot', `snapshot-${nextRevision}`]);
  expect(data.evidence.map(({ action }) => action)).toEqual([
    'partner_decision', 'finding_status_changed', 'finding_comment_added', 'finding_rewrite_changed', 'review_submitted', 'partner_decision',
  ]);
  expect(JSON.stringify(data.evidence)).not.toContain('Updated suggestion');
  expect(JSON.stringify(data.evidence)).not.toContain('Partner note');
});

const manualClause = 'First line\n  Second line with <literal text>.';
const editClause = (revision = initialRevision, text = manualClause, user = associate) =>
  api('patch', `/findings/${findingId}/rewrite`, user).send({ review_revision: revision, replacement_text: text });

test('manual edits preserve the exact text, AI suggestion, attribution and evidence at the new revision', async () => {
  const { data } = mockWorkflow('analyzed');
  const response = await editClause();
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ associate_replacement: manualClause, associate_edited_by: associate.id,
    associate_edit_revision: '11', review_revision: '11' });
  expect(data.finding.suggested_rewrite).toBe('Original suggestion');
  expect(data.evidence).toHaveLength(1);
  expect(data.evidence[0]).toMatchObject({ action: 'finding_rewrite_changed', actor: associate.id, before: '10',
    after: '11', affected: { finding_id: findingId }, changes: { source: 'associate_manual' } });
  expect(JSON.stringify(data.evidence)).not.toContain('Second line');

  ai.rewriteClause.mockResolvedValue({ suggested_rewrite: 'Refreshed AI suggestion' });
  const regenerated = await api('post', `/findings/${findingId}/rewrite`).send({ review_revision: '11', tone: 'firm' });
  expect(regenerated.body.original_suggested_rewrite).toBe('Original suggestion');
  expect(data.finding.associate_replacement).toBe(manualClause);
  expect((await api('post', `/contracts/${contractId}/reanalyze`).send({})).body.error.code).toBe('MANUAL_CLAUSES_PRESENT');
});

test('concurrent manual edits require the current review revision', async () => {
  const { data } = mockWorkflow('in_review');
  const responses = await Promise.all([editClause(), editClause(initialRevision, 'Competing replacement')]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
  expect(data.evidence).toHaveLength(1);
});

test.each(['escalated', 'approved', 'rejected'])('manual edits fail closed in %s', async status => {
  const { data } = mockWorkflow(status);
  const response = await editClause();
  expect(response.body.error.code).toBe('CONTRACT_REVIEW_LOCKED');
  expect(data.finding.associate_replacement).toBeUndefined();
});

test('manual edits require the owning Associate and reject invalid replacement content', async () => {
  const { hooks } = mockWorkflow('analyzed');
  expect((await editClause(initialRevision, manualClause, partner)).status).toBe(403);
  hooks.user = { ...associate, id: 'other-associate' };
  expect((await editClause(initialRevision, manualClause, hooks.user)).status).toBe(403);
  hooks.user = null;
  for (const bad of ['  \n ', 'x'.repeat(16001), 'x\0', '\ud800']) {
    expect((await editClause(initialRevision, bad)).status).toBe(400);
  }
});

test('manual replacement and evidence roll back together if the evidence append fails', async () => {
  const { data, hooks } = mockWorkflow('in_review');
  hooks.appendEvidence = jest.fn().mockRejectedValueOnce(new Error('Mock evidence failure'));
  expect((await editClause()).status).toBe(500);
  expect(data.finding.associate_replacement).toBeUndefined();
  expect(data.contract.review_revision).toBe(initialRevision);
});

test('only one concurrent submission freezes an authorized draft revision', async () => {
  const { data } = mockWorkflow('analyzed');
  const submit = () => api('post', `/contracts/${contractId}/submit`).send({ review_revision: initialRevision });
  const results = await Promise.all([submit(), submit()]);
  expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
  expect(verifiedContractPdfLength).toHaveBeenCalledTimes(1);
  expect(data.snapshots).toEqual([expect.objectContaining({ draft: '10', pending: '11' })]);
  expect(data.evidence).toEqual([expect.objectContaining({ action: 'review_submitted', affected: expect.objectContaining({ snapshot_id: 'snapshot-11' }) })]);
});

test.each(['freezeSnapshot', 'appendEvidence'])('%s failure rolls back submission and snapshot creation', async (failure) => {
  const { data, events, hooks } = mockWorkflow('analyzed');
  hooks[failure] = jest.fn().mockRejectedValueOnce(new Error('evidence persistence failure'));
  const response = await api('post', `/contracts/${contractId}/submit`).send({ review_revision: initialRevision });
  expect(response.status).toBe(500);
  expect(data.contract).toMatchObject({ status: 'analyzed', review_revision: initialRevision });
  expect(data.snapshots).toEqual([]);
  expect(data.evidence).toEqual([]);
  expect(events).toEqual(['ROLLBACK']);
});

test('frozen findings and comments survive Request Changes and resubmission', async () => {
  const { data } = mockWorkflow('analyzed');
  const submit = () => api('post', `/contracts/${contractId}/submit`).send({ review_revision: data.contract.review_revision });
  data.comments.push({ id: 'prior', body: 'Original comment' });
  const first = await submit();
  const firstRevision = first.body.contract.review_revision;
  expect(first.status).toBe(200);
  expect((await decide('request-changes', firstRevision)).status).toBe(200);
  expect((await api('patch', `/findings/${findingId}`).send({ status: 'accepted', review_revision: data.contract.review_revision })).status).toBe(200);
  const second = await submit();
  const secondRevision = second.body.contract.review_revision;
  expect(second.status).toBe(200);
  expect(data.snapshots[0].payload.findings[0]).toMatchObject({ status: 'open', comments: [{ body: 'Original comment' }] });
  expect(data.snapshots[1].payload.findings[0].status).toBe('accepted');
  // A pending read uses stored snapshot content even if live source fields drift.
  data.finding.status = 'dismissed';
  const displayed = await api('get', `/contracts/${contractId}/findings`, partner);
  expect(displayed.body.findings[0].status).toBe('accepted');
  expect(displayed.body.contract.submission_snapshot.id).toBe(`snapshot-${secondRevision}`);
  expect((await decide('approve', secondRevision)).status).toBe(200);
  expect(data.approvals.map(({ evidence_snapshot_id }) => evidence_snapshot_id)).toEqual([`snapshot-${firstRevision}`, `snapshot-${secondRevision}`]);
});

test('legacy escalations remain readable but cannot receive any Partner decision', async () => {
  const { data } = mockWorkflow('escalated');
  data.snapshots = [];
  const read = await api('get', `/contracts/${contractId}/findings`, partner);
  expect(read.body.contract.submission_snapshot).toBeNull();
  for (const action of ['approve', 'reject', 'request-changes']) {
    const response = await decide(action);
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('SUBMISSION_SNAPSHOT_REQUIRED');
  }
  expect(data.approvals).toEqual([]);
  expect(data.contract.status).toBe('escalated');
});

test('invalid pending evidence blocks both the review read and the decision', async () => {
  const { data, hooks } = mockWorkflow('escalated');
  hooks.readSnapshot = jest.fn().mockRejectedValue(Object.assign(new Error('snapshot failed verification'), { code: 'P1D02' }));
  expect((await api('get', `/contracts/${contractId}/findings`, partner)).body.error.code).toBe('SUBMISSION_SNAPSHOT_INVALID');
  expect((await decide('reject')).body.error.code).toBe('SUBMISSION_SNAPSHOT_INVALID');
  expect(data.approvals).toEqual([]);
});

test('a stale submit, finding decision and comment cannot carry into a reopened review', async () => {
  const { data } = mockWorkflow('analyzed');
  const submit = await api('post', `/contracts/${contractId}/submit`).send({ review_revision: initialRevision });
  expect((await decide('request-changes', submit.body.contract.review_revision)).status).toBe(200);
  const responses = await Promise.all([
    api('post', `/contracts/${contractId}/submit`).send({ review_revision: initialRevision }),
    api('patch', `/findings/${findingId}`).send({ status: 'dismissed', review_revision: initialRevision }),
    api('post', `/findings/${findingId}/comments`).send({ body: 'Earlier round', review_revision: initialRevision }),
  ]);
  expect(responses.map((response) => response.body.error.code)).toEqual(Array(3).fill('STALE_REVIEW_REVISION'));
  expect(data.contract.status).toBe('in_review');
  expect(data.finding.status).toBe('open');
  expect(data.comments).toHaveLength(0);
});

test('concurrent review edits at one revision commit exactly one mutation', async () => {
  const { data } = mockWorkflow('in_review');
  const edit = (status) => api('patch', `/findings/${findingId}`).send({ status, review_revision: initialRevision });
  const results = await Promise.all([edit('accepted'), edit('dismissed')]);
  expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
  expect(data.contract.review_revision).toBe('11');
  expect(data.evidence).toEqual([expect.objectContaining({ action: 'finding_status_changed', actor: associate.id, before: '10', after: '11' })]);
  expect(data.finding.status).toBe(results.find((response) => response.status === 200).body.finding.status);
});

test('legacy null-organization content is available only to its uploader', async () => {
  const { data, hooks } = mockWorkflow('analyzed');
  data.contract.organization_id = null;
  expect((await api('get', `/contracts/${contractId}/findings`, partner)).status).toBe(404);
  expect((await api('get', `/findings/${findingId}/comments`, partner)).status).toBe(404);
  expect((await api('get', `/contracts/${contractId}/findings`)).body.contract.review_revision).toBe(initialRevision);
  expect((await api('get', `/findings/${findingId}/comments`)).status).toBe(200);
  data.contract.organization_id = 'org';
  hooks.user = { ...partner, organization_id: null };
  expect((await api('get', `/contracts/${contractId}/findings`, partner)).status).toBe(404);
  expect((await api('get', `/findings/${findingId}/comments`, partner)).status).toBe(404);
});

test('template selection is scoped, prefers a tenant default and rejects missing or foreign templates', async () => {
  db.query.mockImplementation(async (sql, params) => {
    expect(sql).toContain("status = 'active'");
    expect(sql).toContain('organization_id = $1 OR organization_id IS NULL');
    expect(sql).toContain('ORDER BY (organization_id IS NULL)');
    expect(params[0]).toBe('org');
    return { rows: [] };
  });
  await expect(resolveAnalysisTemplate('org')).rejects.toMatchObject({ status: 409, code: 'ANALYSIS_TEMPLATE_REQUIRED' });
  await expect(resolveAnalysisTemplate('org', templateId)).rejects.toMatchObject({ status: 404 });
  db.query.mockResolvedValueOnce({ rows: [{ id: templateId }] });
  await expect(resolveAnalysisTemplate('org')).resolves.toBe(templateId);
});

test('a delayed rewrite cannot write into a reopened review', async () => {
  const { data } = mockWorkflow('analyzed');
  ai.rewriteClause.mockImplementation(async () => {
    const submission = await api('post', `/contracts/${contractId}/submit`).send({ review_revision: initialRevision });
    expect((await decide('request-changes', submission.body.contract.review_revision)).status).toBe(200);
    return { suggested_rewrite: 'Stale suggestion' };
  });

  const response = await api('post', `/findings/${findingId}/rewrite`).send({ tone: 'firm', review_revision: initialRevision });
  expect(response.status).toBe(409);
  expect(response.body.error.code).toBe('STALE_REVIEW_REVISION');
  expect(data.finding.suggested_rewrite).toBe('Original suggestion');
});

test.each(['escalated', 'approved', 'rejected'])('blocks reanalysis in %s without replacing the template or queuing', async (status) => {
  const { data } = mockWorkflow(status);
  const response = await api('post', `/contracts/${contractId}/reanalyze`).send({ template_id: templateId });
  expect(response.status).toBe(409);
  expect(response.body.error.code).toBe('INVALID_STATUS_TRANSITION');
  expect(data.contract).toMatchObject({ status, template_id: null, workflow_revision: initialRun });
  expect(queue.enqueue).not.toHaveBeenCalled();
});

test('reserves reanalysis once and rejects submission while that run is queued', async () => {
  const { data } = mockWorkflow('in_review');
  const reanalyze = () => api('post', `/contracts/${contractId}/reanalyze`).send({ template_id: templateId });
  const responses = await Promise.all([reanalyze(), reanalyze()]);
  expect(responses.map((response) => response.status).sort()).toEqual([202, 409]);
  expect(data.contract).toMatchObject({ status: 'processing', template_id: templateId });
  expect(queue.enqueue).toHaveBeenCalledTimes(1);
  expect((await api('post', `/contracts/${contractId}/submit`).send({})).status).toBe(409);
});

test('does not run stale queued analysis or overwrite a protected state on a late failure', async () => {
  const { data } = mockWorkflow('processing');
  queue.enqueue.mockImplementation((id, task) => task());
  await runAsyncPipeline(contractId, 'older-revision');
  expect(ai.ingestContract).not.toHaveBeenCalled();

  ai.ingestContract.mockImplementation(async () => {
    Object.assign(data.contract, { status: 'escalated', workflow_revision: 'newer-revision' });
    throw new Error('Delayed worker failure');
  });
  await runAsyncPipeline(contractId, initialRun);
  expect(ai.ingestContract).toHaveBeenCalledWith(expect.objectContaining({ analysisRevision: initialRun }));
  expect(ai.analyzeContract).not.toHaveBeenCalled();
  expect(data.contract.status).toBe('escalated');
  expect(progress.getProgress(contractId).stage).not.toBe('FAILED');
});

test('claims an uploaded contract once and passes the reserved revision to both AI calls', async () => {
  const { data } = mockWorkflow('uploaded');
  data.contract.template_id = templateId;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  queue.enqueue.mockImplementation((id, task) => task());
  ai.ingestContract.mockResolvedValue({ page_count: 1 });
  ai.analyzeContract.mockResolvedValue({ overall_risk_score: 20 });

  await Promise.all([runAsyncPipeline(contractId), runAsyncPipeline(contractId)]);
  const { workflow_revision: revision } = data.contract;
  expect(revision).not.toBe(initialRun);
  expect(ai.ingestContract).toHaveBeenCalledTimes(1);
  expect(ai.ingestContract).toHaveBeenCalledWith({ contractId, analysisRevision: revision });
  expect(ai.analyzeContract).toHaveBeenCalledTimes(1);
  expect(ai.analyzeContract).toHaveBeenCalledWith({ contractId, analysisRevision: revision });
});

test('concurrent approvals and later retries create one decision', async () => {
  const { data, events } = mockWorkflow('escalated');
  const responses = await Promise.all([decide('approve'), decide('approve')]);
  expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
  expect((await decide('approve')).body.error.code).toBe('STALE_REVIEW_DECISION');
  expect(data.contract.status).toBe('approved');
  expect(data.approvals).toHaveLength(1);
  expect(data.evidence).toHaveLength(1);
  expect(events).toEqual(['COMMIT', 'ROLLBACK', 'ROLLBACK']);
});

test('a Partner decision must include the revision of the pending review', async () => {
  const { data } = mockWorkflow('escalated');
  const response = await api('post', `/contracts/${contractId}/reject`, partner).send({ note: 'Partner note' });
  expect(response.status).toBe(409);
  expect(response.body.error.code).toBe('STALE_REVIEW_DECISION');
  expect(data.contract.status).toBe('escalated');
  expect(data.approvals).toHaveLength(0);
});

test('rolls back a failed approval insert and allows a retry of the same round', async () => {
  const { data, events, hooks } = mockWorkflow('escalated');
  hooks.insertApproval = jest.fn().mockRejectedValueOnce(new Error('Mock insert failed'));
  expect((await decide('approve')).status).toBe(500);
  expect(events).toEqual(['ROLLBACK']);
  expect(data.contract).toMatchObject({ status: 'escalated', review_revision: initialRevision });
  expect(data.approvals).toHaveLength(0);
  expect((await decide('approve')).status).toBe(200);
  expect(data.approvals).toHaveLength(1);
});

test('a failed evidence append rolls back the approval and contract revision', async () => {
  const { data, events, hooks } = mockWorkflow('escalated');
  hooks.appendEvidence = jest.fn().mockRejectedValueOnce(new Error('Evidence insert failed'));
  expect((await decide('approve')).status).toBe(500);
  expect(data.approvals).toEqual([]);
  expect(data.evidence).toEqual([]);
  expect(data.contract).toMatchObject({ status: 'escalated', review_revision: initialRevision });
  expect(events).toEqual(['ROLLBACK']);
  expect((await decide('approve')).status).toBe(200);
  expect(data.evidence).toHaveLength(1);
});

test('a final report failure rolls back the Partner decision and allows the same revision to retry', async () => {
  const { data, events } = mockWorkflow('escalated');
  const report = require('../src/services/finalReviewReport');
  report.createFinalReport.mockRejectedValueOnce(new Error('Renderer unavailable'));
  expect((await decide('approve')).status).toBe(503);
  expect(events).toEqual(['ROLLBACK']);
  expect(data.contract).toMatchObject({ status: 'escalated', review_revision: initialRevision });
  expect(data.approvals).toEqual([]);
  expect(data.evidence).toEqual([]);
  expect((await decide('approve')).status).toBe(200);
  expect(data.approvals).toHaveLength(1);
  expect(data.evidence[0].changes.final_report_sha256).toMatch(/^[0-9a-f]{64}$/);
});

test('approval of material findings requires explicit acknowledgment and rationale bound to the snapshot', async () => {
  const { data } = mockWorkflow('escalated');
  const verification = require('../src/services/submissionVerification').readVerification;
  const prior = await verification();
  verification.mockResolvedValue({ ...prior, verified: { ...prior.verified, snapshot: { findings: [
    { id: findingId, risk_level: 'HIGH', status: 'open', verified: true, text_span: 'Vendor shall not be liable for any damages.' },
  ] } } });
  expect((await decide('approve')).body.error.code).toBe('MATERIAL_RISK_ACKNOWLEDGMENT_REQUIRED');
  expect(data.approvals).toHaveLength(0);
  const approve = note => api('post', `/contracts/${contractId}/approve`, partner).send({
    snapshot_id: 'initial-snapshot', review_revision: initialRevision, acknowledge_material_risks: true, note,
  });
  expect((await approve('  ')).status).toBe(400);
  expect((await approve('Recorded rationale')).status).toBe(200);
  expect(data.evidence[0].changes.material_risk_acknowledgment).toEqual({ policy: 'high-or-source-review.v1', finding_ids: [findingId] });
});

test('a failed evidence append rolls back a finding mutation', async () => {
  const { data, events, hooks } = mockWorkflow('in_review');
  hooks.appendEvidence = jest.fn().mockRejectedValueOnce(new Error('Evidence insert failed'));
  const response = await api('patch', `/findings/${findingId}`).send({ status: 'accepted', review_revision: initialRevision });
  expect(response.status).toBe(500);
  expect(data.finding.status).toBe('open');
  expect(data.contract.review_revision).toBe(initialRevision);
  expect(data.evidence).toEqual([]);
  expect(events).toEqual(['ROLLBACK']);
});

test.each(['INSERT', 'COMMIT'])('batch cleanup preserves queued files and handles a later %s failure', async (failurePoint) => {
  mockBatchFiles = ['first.pdf', 'second.pdf', 'third.pdf'].map((name) => ({ path: `fixture-${name}`, originalname: name }));
  const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => {});
  db.query.mockImplementation(async (sql) => {
    if (sql.includes('FROM users')) return { rows: [associate] };
    if (sql.includes('FROM templates')) return { rows: [{ id: templateId }] };
    if (sql.includes('SELECT id, title, status FROM contracts')) return { rows: [] };
    throw new Error(`Unexpected batch query: ${sql}`);
  });
  db.getClient.mockImplementation(async () => {
    let secondFile;
    return {
      release: jest.fn(),
      query: async (sql, params) => {
        if (sql.includes('INSERT INTO contracts')) {
          secondFile = params[3] === mockBatchFiles[1].path;
          if (secondFile && failurePoint === 'INSERT') throw new Error('Insert failed');
          return { rows: [{ id: contractId, file_path: params[3], status: 'uploaded' }] };
        }
        if (sql.includes('record_contract_evidence')) {
          expect(params.slice(0, 7)).toEqual([contractId, 'contract_uploaded', associate.id, associate.role, 'org', null, '0']);
          return { rows: [] };
        }
        if (sql === 'COMMIT' && secondFile && failurePoint === 'COMMIT') throw new Error('Connection lost at commit');
        expect(['BEGIN', 'COMMIT', 'ROLLBACK']).toContain(sql);
      },
    };
  });

  const response = await api('post', '/contracts/batch').send({ template_id: templateId });
  expect(response.status).toBe(500);
  expect(queue.enqueue).toHaveBeenCalledTimes(1);
  const removed = unlink.mock.calls.map(([filePath]) => filePath);
  expect(removed).toEqual(mockBatchFiles.slice(failurePoint === 'INSERT' ? 1 : 2).map((file) => file.path));
});
