const request = require('supertest');
const app = require('../src/app');
const db = require('../src/config/db');

describe('Priority 3: Executive Risk Reports API', () => {
  let associateToken;
  let contractId;
  let findingId;

  let snapshotId;

  beforeAll(async () => {
    // 1. Authenticate
    const authRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'associate@demo.com', password: 'Demo@123' });
    associateToken = authRes.body.token;
    const orgId = authRes.body.user.organization_id;

    // 2. Insert test contract
    const cRes = await db.query(
      `INSERT INTO contracts (organization_id, title, original_filename, file_path, uploaded_by, status, overall_risk_score, page_count)
       VALUES ($1, 'Executive Report Test Agreement', 'test_agreement.pdf', '/tmp/test.pdf', '11111111-1111-1111-1111-111111111111', 'in_review', 82, 3)
       RETURNING id`,
      [orgId]
    );
    contractId = cRes.rows[0].id;

    // 3. Insert findings
    const fRes = await db.query(
      `INSERT INTO findings (contract_id, clause_type, risk_level, page, text_span, reason, suggested_rewrite, status)
       VALUES ($1, 'limitation_of_liability', 'HIGH', 2, 'Vendor liability shall be completely uncapped.', 'Exposes company to unlimited damages.', 'Liability shall be capped at 12 months fees.', 'accepted')
       RETURNING id`,
      [contractId]
    );
    findingId = fRes.rows[0].id;

    // 4. Insert comment
    await db.query(
      `INSERT INTO comments (finding_id, user_id, body)
       VALUES ($1, '11111111-1111-1111-1111-111111111111', 'Verified with General Counsel; standard cap requested.')`,
      [findingId]
    );

    // 5. Insert signed snapshot, approval, and final report inside one deferred-constraint transaction
    const client = await db.getClient();
    try {
      await client.query('BEGIN');
      const fp = 'a'.repeat(64);
      await client.query(
        `INSERT INTO signing_credentials (user_id, organization_id, email, public_key, fingerprint)
         VALUES ('11111111-1111-1111-1111-111111111111', $1, 'associate@demo.com', 'test-pub-key-reports', $2)
         ON CONFLICT (user_id, organization_id) WHERE revoked_at IS NULL DO NOTHING`,
        [orgId, fp]
      );
      const credRes = await client.query(
        `SELECT fingerprint FROM signing_credentials WHERE user_id = '11111111-1111-1111-1111-111111111111' AND organization_id = $1 AND revoked_at IS NULL`,
        [orgId]
      );
      const activeFp = credRes.rows[0].fingerprint;

      const snapRes = await client.query(
        `INSERT INTO evidence_snapshots (contract_id, organization_id, draft_revision, pending_review_revision, canonical_bytes, snapshot_hash)
         VALUES ($1, $2, 0, 1, '\\x7b7d'::bytea, digest('\\x7b7d'::bytea, 'sha256'))
         RETURNING id`,
        [contractId, orgId]
      );
      snapshotId = snapRes.rows[0].id;

      await client.query(
        `INSERT INTO submission_signatures (snapshot_id, contract_id, organization_id, signer_id, partner_id, credential_fingerprint, challenge_id, proof_bytes, proof_sha256)
         VALUES ($1, $2, $3, '11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222', $4, gen_random_uuid(), '\\x7b7d'::bytea, encode(digest('\\x7b7d'::bytea, 'sha256'), 'hex'))`,
        [snapshotId, contractId, orgId, activeFp]
      );

      const appRes = await client.query(
        `INSERT INTO approvals (contract_id, decided_by, decision, note, evidence_snapshot_id)
         VALUES ($1, '22222222-2222-2222-2222-222222222222', 'approved', 'Approved subject to standard 12-month cap.', $2)
         RETURNING id`,
        [contractId, snapshotId]
      );
      const approvalId = appRes.rows[0].id;

      await client.query(
        `INSERT INTO final_review_reports (snapshot_id, approval_id, pdf_bytes, pdf_sha256)
         VALUES ($1, $2, '%PDF-1.4\n'::bytea, encode(digest('%PDF-1.4\n'::bytea, 'sha256'), 'hex'))`,
        [snapshotId, approvalId]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    if (contractId) {
      await db.query('DELETE FROM final_review_reports WHERE snapshot_id = $1', [snapshotId]);
      await db.query('DELETE FROM approvals WHERE contract_id = $1', [contractId]);
      await db.query('DELETE FROM submission_signatures WHERE contract_id = $1', [contractId]);
      await db.query('DELETE FROM evidence_snapshots WHERE contract_id = $1', [contractId]);
      await db.query('DELETE FROM comments WHERE finding_id = $1', [findingId]);
      await db.query('DELETE FROM findings WHERE contract_id = $1', [contractId]);
      await db.query('DELETE FROM contracts WHERE id = $1', [contractId]);
    }
    await db.pool.end();
  });

  test('GET /api/contracts/:id/report returns structured JSON report data', async () => {
    const res = await request(app)
      .get(`/api/contracts/${contractId}/report`)
      .set('Authorization', `Bearer ${associateToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('report');
    const { contract, findings, approval } = res.body.report;

    expect(contract.title).toBe('Executive Report Test Agreement');
    expect(contract.overall_risk_score).toBe(82);
    expect(findings.length).toBeGreaterThanOrEqual(1);

    const firstFinding = findings[0];
    expect(firstFinding.clause_type).toBe('limitation_of_liability');
    expect(firstFinding.risk_level).toBe('HIGH');
    expect(firstFinding.comments.length).toBe(1);
    expect(firstFinding.comments[0].body).toContain('General Counsel');

    expect(approval).not.toBeNull();
    expect(approval.decision).toBe('approved');
    expect(approval.note).toContain('12-month cap');
  });

  test('GET /api/contracts/:id/report/pdf streams downloadable binary PDF', async () => {
    const res = await request(app)
      .get(`/api/contracts/${contractId}/report/pdf`)
      .set('Authorization', `Bearer ${associateToken}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(res.headers['content-disposition']).toContain('.pdf');

    // Verify valid PDF magic bytes (%PDF-)
    expect(res.body.slice(0, 5).toString('utf-8')).toBe('%PDF-');
    expect(res.body.length).toBeGreaterThan(1000);
  });

  test('GET /api/contracts/:id/report?format=pdf streams PDF directly', async () => {
    const res = await request(app)
      .get(`/api/contracts/${contractId}/report?format=pdf`)
      .set('Authorization', `Bearer ${associateToken}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.body.slice(0, 5).toString('utf-8')).toBe('%PDF-');
  });

  test('GET /api/contracts/:id/report returns 404 for nonexistent contract', async () => {
    const res = await request(app)
      .get('/api/contracts/a0000000-0000-4000-8000-000000000000/report')
      .set('Authorization', `Bearer ${associateToken}`);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('CONTRACT_NOT_FOUND');
  });

  test('GET /api/contracts/:id/report rejects unauthenticated requests with 401', async () => {
    const res = await request(app).get(`/api/contracts/${contractId}/report`);
    expect(res.status).toBe(401);
  });
});
