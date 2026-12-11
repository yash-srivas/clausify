jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
jest.mock('../src/services/contractWorkflow', () => ({ withTransaction: jest.fn() }));

const { webcrypto, randomUUID } = require('node:crypto');
const nodemailer = require('nodemailer');
const { withTransaction } = require('../src/services/contractWorkflow');
const { sendOtp, publishNotice } = require('../src/services/reviewMail');
const format = require('../src/services/evidenceFormat');
const { MANIFEST, PROOF, CONSENT, verifyAssociateProof } = require('../src/services/associateProof');
const { checkOtp, digestOtp } = require('../src/services/signingCrypto');
const { createFinalReport, loadFinalReport } = require('../src/services/finalReviewReport');
const { sanitizeMetadata } = require('../src/middleware/audit');

const binding = {
  contractId: randomUUID(), organizationId: randomUUID(), associateId: randomUUID(),
  draftRevision: '18', pendingRevision: '19', snapshotHash: 'a'.repeat(64), pdfHash: 'b'.repeat(64),
  signedAt: '2026-01-01T12:01:00.000000Z',
};
const partnerId = randomUUID();
let manifest;
let proof;
let privateKey;

beforeAll(async () => {
  const key = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  expect(key.privateKey.extractable).toBe(false);
  privateKey = key.privateKey;
  const spki = Buffer.from(await webcrypto.subtle.exportKey('spki', key.publicKey));
  manifest = {
    format: MANIFEST, consent: CONSENT, algorithm: 'ES256', contract_id: binding.contractId, organization_id: binding.organizationId,
    organization_name: 'Example Legal',
    associate_id: binding.associateId, associate_role: 'associate', partner_id: partnerId, challenge_id: randomUUID(),
    draft_revision: binding.draftRevision, pending_revision: binding.pendingRevision, snapshot_sha256: binding.snapshotHash,
    pdf_sha256: binding.pdfHash, credential_sha256: format.sha256(spki), issued_at: '2026-01-01T12:00:00.000Z',
    expires_at: '2026-01-01T12:10:00.000Z',
  };
  const signature = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, Buffer.from(format.canonical(manifest)));
  proof = { format: PROOF, manifest, public_key: spki.toString('base64url'), enrolled_at: '2026-01-01T11:00:00.000Z',
    authorized_at: '2026-01-01T12:00:55.000Z', signature: Buffer.from(signature).toString('base64url') };
});

function verifyRecord(record, expected = {}) {
  const bytes = Buffer.from(format.canonical(record));
  return verifyAssociateProof(bytes, { ...binding, proofHash: format.sha256(bytes), ...expected }, format);
}

test('verifies a nonextractable WebCrypto key signature on the exact canonical review manifest', () => {
  expect(verifyRecord(proof).manifest).toEqual(manifest);
});

test.each([false, true])('verifies resubmission against the actual preceding event (substituted = %s)', async (substituted) => {
  const prior = { approval_id: randomUUID(), snapshot_id: randomUUID() };
  const responds_to = substituted ? { ...prior, approval_id: randomUUID() } : prior;
  const snapshotId = randomUUID();
  const actor = { id: binding.associateId, role: 'associate', organization_id: binding.organizationId };
  const snapshotBytes = Buffer.from(format.canonical({
    format: 'clausify.submission.snapshot.v1',
    contract: { id: binding.contractId, organization_id: binding.organizationId },
    submitted_by: actor, draft_revision: '18', pending_review_revision: '19',
    original_pdf: { sha256: binding.pdfHash, byte_length: '100', artifact: { storage: 'clausify.upload_root.v1', filename: 'review.pdf' } },
    findings: [], analysis: { coverage: 'not_recorded' },
  }));
  const snapshotHash = format.sha256(snapshotBytes);
  const revisedManifest = { ...manifest, snapshot_sha256: snapshotHash, responds_to };
  const signature = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, Buffer.from(format.canonical(revisedManifest)));
  const signingBytes = Buffer.from(format.canonical({ ...proof, manifest: revisedManifest, signature: Buffer.from(signature).toString('base64url') }));
  let previous_hash = null;
  const eventBytes = [
    { action: 'evidence_baseline', revision_before: null, revision_after: '15' },
    { action: 'partner_decision', revision_before: '16', revision_after: '17', affected: prior, changes: { decision: 'changes_requested' } },
    { action: 'finding_status_changed', revision_before: '17', revision_after: '18' },
    { action: 'review_submitted', revision_before: '18', revision_after: '19', actor,
      affected: { snapshot_id: snapshotId, responds_to },
      changes: { snapshot_sha256: snapshotHash, recorded_pdf_sha256: binding.pdfHash, signing_proof_sha256: format.sha256(signingBytes) } },
  ].map((event, index) => {
    const bytes = Buffer.from(format.canonical({
      format: 'clausify.evidence.event.v1', contract_id: binding.contractId, organization_id: binding.organizationId,
      sequence: String(index + 1), recorded_at: binding.signedAt, previous_hash, ...event,
    }));
    previous_hash = format.sha256(bytes);
    return bytes;
  });
  const verify = () => format.verifyRecords({ ...binding, snapshotBytes, snapshotHash, snapshotId, eventBytes, signingBytes });
  if (substituted) expect(verify).toThrow('Preceding Request Changes decision binding mismatch');
  else expect(verify().signed.manifest.responds_to).toEqual(prior);
});

test.each([
  ['recipient', () => ({ ...proof, manifest: { ...manifest, partner_id: randomUUID() } })],
  ['credential timestamp', () => ({ ...proof, enrolled_at: '2026-01-01T12:02:00.000Z' })],
  ['expired authorization', () => ({ ...proof, authorized_at: '2026-01-01T12:10:01.000Z' })],
  ['signature', () => ({ ...proof, signature: 'n'.repeat(86) })],
])('rejects substituted %s despite a recomputed proof digest', (_name, mutate) => {
  expect(() => verifyRecord(mutate())).toThrow();
});

test.each([
  { pdfHash: 'e'.repeat(64) }, { organizationId: randomUUID() }, { pendingRevision: '20' },
  { signedAt: '2026-01-01T12:00:01.000000Z' }, { proofHash: 'f'.repeat(64) },
])('rejects a proof outside the witnessed binding %p', expected => {
  expect(() => verifyRecord(proof, expected)).toThrow();
});

test('OTP HMAC is bound to challenge and the OTP and signature are redacted from audit logs', () => {
  const pepper = 'temporary-test-pepper';
  const digest = digestOtp(pepper, 'challenge-a', '00420000');
  expect(checkOtp(pepper, 'challenge-a', '00420000', digest)).toBe(true);
  expect(checkOtp(pepper, 'challenge-b', '00420000', digest)).toBe(false);
  expect(checkOtp(pepper, 'challenge-a', '00000000', digest)).toBe(false);
  expect(sanitizeMetadata({ body: { otp: '00420000', signature: 'evidence', review_revision: '19' } }))
    .toEqual({ body: { otp: '[REDACTED]', signature: '[REDACTED]', review_revision: '19' } });
});

test('SMTP requires TLS and sends the OTP to a single registered address', async () => {
  const original = process.env;
  process.env = { ...original, SMTP_HOST: 'smtp.example.invalid', SMTP_PORT: '587', SMTP_USER: 'test', SMTP_PASSWORD: 'test',
    SMTP_FROM: 'legal@example.invalid' };
  const sendMail = jest.fn().mockResolvedValue({ accepted: ['account@example.invalid'] });
  nodemailer.createTransport.mockReturnValue({ sendMail });
  try {
    await sendOtp('account@example.invalid', '00420000', 'submit');
    expect(nodemailer.createTransport).toHaveBeenCalledWith(expect.objectContaining({ secure: false, requireTLS: true }));
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: 'account@example.invalid', text: expect.stringContaining('00420000') }));
    await expect(sendOtp('one@example.invalid,two@example.invalid', '00420000', 'submit')).rejects.toThrow();
  } finally {
    process.env = original;
  }
});

test.each([['SENT', true], ['RETRY', false]])('notification worker returns %s using the transactional mailbox', async (status, succeeds) => {
  const snapshot_id = randomUUID();
  const query = jest.fn().mockResolvedValueOnce({ rows: [{ snapshot_id, kind: 'changes_requested', attempts: 0, email: 'test@example.invalid' }] })
    .mockResolvedValueOnce({ rows: [{ relay_claim: '2026-01-01 00:00:00.123456+00' }] }).mockResolvedValueOnce({ rowCount: 1 });
  withTransaction.mockImplementation(fn => fn({ query }));
  const send = succeeds ? jest.fn().mockResolvedValue() : jest.fn().mockRejectedValue({ responseCode: 451 });
  expect(await publishNotice(send)).toBe(status);
  expect(send).toHaveBeenCalledWith('test@example.invalid', 'Clausify review update',
    expect.stringContaining('requested changes'), expect.stringContaining(snapshot_id));
  expect(query.mock.calls[1][0]).toContain('SET attempts=attempts+1');
  expect(query.mock.calls[2][1][4]).toBe(!succeeds);
});

test('final report renders deterministically from immutable inputs and download detects replacement', async () => {
  const verified = {
    snapshot: { contract: { id: binding.contractId, title: 'Example review', organization_id: binding.organizationId },
      pending_review_revision: '19', findings: [{ clause_type: 'liability', risk_level: 'HIGH', page: '1',
        text_span: 'Unlimited liability', reason: 'No cap', original_suggested_rewrite: 'Add a cap',
        suggested_rewrite: 'Cap fees at twelve months', associate_replacement: 'Cap fees at six months.\nNotify the parties in writing.',
        associate_edited_by: binding.associateId, associate_editor_name: 'Associate',
        associate_edited_at: binding.signedAt, associate_edit_revision: '18', status: 'accepted',
        comments: [{ body: 'Accepted for negotiation', user_name: 'Associate', created_at: binding.signedAt }] }] },
    pdf: { sha256: binding.pdfHash },
    signingStatus: { associate_id: binding.associateId, associate_name: 'Associate', signed_at: binding.signedAt,
      snapshot_sha256: binding.snapshotHash, credential_sha256: 'c'.repeat(64) },
    result: { snapshot_id: randomUUID(), stream_id: binding.contractId, checkpoint_sequence: '5', chain_head: 'd'.repeat(64) },
  };
  const decision = { approvalId: randomUUID(), decision: 'approved', decidedAt: '2026-01-01T12:05:00.000000Z',
    partner: { id: partnerId, name: 'Partner' }, finalRevision: '20', note: 'Approved' };
  const bytes = await createFinalReport(verified, decision);
  expect(bytes.equals(await createFinalReport(verified, decision))).toBe(true);
  const altered = structuredClone(verified);
  altered.snapshot.findings[0].associate_replacement = 'Cap fees at three months.\nNotify the parties in writing.';
  expect(bytes.equals(await createFinalReport(altered, decision))).toBe(false);
  const approval = { id: decision.approvalId, decision: decision.decision };
  const stored = { pdf_bytes: bytes, pdf_sha256: format.sha256(bytes) };
  const event = { changes: { final_report_sha256: stored.pdf_sha256 } };
  const client = { query: jest.fn().mockResolvedValue({ rows: [stored] }) };
  await expect(loadFinalReport(client, verified.result.snapshot_id, approval, event)).resolves.toEqual(stored);
  stored.pdf_bytes = Buffer.concat([bytes, Buffer.from('tampered')]);
  stored.pdf_sha256 = format.sha256(stored.pdf_bytes);
  await expect(loadFinalReport(client, verified.result.snapshot_id, approval, event)).rejects.toThrow('failed evidence verification');
});
