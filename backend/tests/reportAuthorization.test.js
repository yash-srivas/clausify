jest.mock('../src/config/db', () => ({ query: jest.fn() }));
jest.mock('../src/config/env', () => ({ jwtSecret: 'report-authorization-test-key' }));
jest.mock('../src/utils/fileValidator', () => ({
  upload: {
    single: () => (req, res, next) => next(),
    array: () => (req, res, next) => next(),
  },
}));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const db = require('../src/config/db');
const { jwtSecret } = require('../src/config/env');
const contractsRouter = require('../src/routes/contracts.routes');
const errorHandler = require('../src/middleware/errorHandler');

const app = express();
app.use('/api/contracts', contractsRouter);
app.use(errorHandler);

const contractId = '7e27bb49-67a8-4d65-a2f2-6fb779efaf11';
const organizationA = '7b30b7c8-2eb3-4a2f-bf02-d28b393c73ad';
const organizationB = '8c41c8d9-3fc4-4b30-af13-e39c404d84be';
const ownerId = '9d52d9e0-4ad5-4c41-af24-f40d515e95cf';
const otherUserId = 'a063e0f1-5be6-4d52-af35-a51e626fa6da';

const reportPaths = ['/report', '/report/pdf', '/report?format=pdf'];
const accessCases = [
  ['same-tenant Associate owner', 'associate', organizationA, organizationA, ownerId, 200],
  ['same-tenant Associate non-owner', 'associate', organizationA, organizationA, otherUserId, 403],
  ['same-tenant Partner', 'partner', organizationA, organizationA, otherUserId, 200],
  ['same-tenant Admin', 'admin', organizationA, organizationA, otherUserId, 200],
  ['cross-tenant Associate owner', 'associate', organizationB, organizationA, ownerId, 404],
  ['cross-tenant Associate non-owner', 'associate', organizationB, organizationA, otherUserId, 404],
  ['cross-tenant Partner', 'partner', organizationB, organizationA, otherUserId, 404],
  ['cross-tenant Admin', 'admin', organizationB, organizationA, otherUserId, 404],
  ['unassigned Associate owner of a tenant contract', 'associate', null, organizationA, ownerId, 404],
  ['unassigned Partner requesting a tenant contract', 'partner', null, organizationA, otherUserId, 404],
  ['unassigned Admin requesting a tenant contract', 'admin', null, organizationA, otherUserId, 404],
  ['assigned Associate owner of a legacy contract', 'associate', organizationA, null, ownerId, 200],
  ['unassigned Associate owner of a legacy contract', 'associate', null, null, ownerId, 200],
  ['unassigned Partner owner of a legacy contract', 'partner', null, null, ownerId, 200],
  ['unassigned Admin owner of a legacy contract', 'admin', null, null, ownerId, 200],
  ['unassigned Associate non-owner of a legacy contract', 'associate', null, null, otherUserId, 404],
  ['assigned Partner non-owner of a legacy contract', 'partner', organizationA, null, otherUserId, 404],
  ['unassigned Partner non-owner of a legacy contract', 'partner', null, null, otherUserId, 404],
  ['assigned Admin non-owner of a legacy contract', 'admin', organizationA, null, otherUserId, 404],
  ['unassigned Admin non-owner of a legacy contract', 'admin', null, null, otherUserId, 404],
];

beforeEach(() => db.query.mockReset());

describe.each(reportPaths)('Report authorization for %s', (reportPath) => {
  test.each(accessCases)('%s', async (label, role, userOrg, contractOrg, userId, expectedStatus) => {
    const user = { id: userId, role, organization_id: userOrg, is_active: true };
    const contract = { id: contractId, title: 'Test Agreement', uploader_id: ownerId, overall_risk_score: 40 };
    const finding = { id: 'finding-1', risk_level: 'MEDIUM', text_span: 'Test excerpt' };

    db.query.mockResolvedValueOnce({ rows: [user] });
    db.query.mockImplementationOnce(async (sql, [id, organizationId, requestedBy]) => {
      // Check the SQL predicate and model its null and equality behavior without a database.
      expect(sql.replace(/\s+/g, ' ')).toContain(
        'WHERE c.id = $1 AND (c.organization_id = $2 OR (c.organization_id IS NULL AND c.uploaded_by = $3))'
      );
      expect([id, organizationId, requestedBy]).toEqual([contractId, userOrg, userId]);
      const canRead = contractOrg === null ? requestedBy === ownerId : organizationId === contractOrg;
      return { rows: canRead ? [contract] : [] };
    });
    db.query.mockResolvedValueOnce({ rows: [finding] });
    db.query.mockResolvedValueOnce({ rows: [{ finding_id: finding.id, body: 'Test comment' }] });
    db.query.mockResolvedValueOnce({ rows: [{ decision: 'approved' }] });

    const response = await request(app)
      .get(`/api/contracts/${contractId}${reportPath}`)
      .set('Authorization', `Bearer ${jwt.sign({ sub: userId }, jwtSecret)}`);

    expect(response.status).toBe(expectedStatus);
    if (expectedStatus !== 200) {
      expect(response.body.error.code).toBe(expectedStatus === 403 ? 'FORBIDDEN' : 'CONTRACT_NOT_FOUND');
      expect(response.body).not.toHaveProperty('report');
      expect(response.headers['content-disposition']).toBeUndefined();
      expect(db.query).toHaveBeenCalledTimes(2);
      return;
    }

    expect(db.query.mock.calls.slice(2).map(([sql]) => sql)).toEqual([
      expect.stringContaining('FROM findings'),
      expect.stringContaining('FROM comments'),
      expect.stringContaining('FROM approvals'),
    ]);
    if (reportPath === '/report') {
      expect(response.body.report).toMatchObject({
        contract,
        findings: [{ ...finding, comments: [{ body: 'Test comment' }] }],
        approval: { decision: 'approved' },
      });
    } else {
      expect(response.headers['content-type']).toContain('application/pdf');
      expect(response.headers['content-disposition']).toContain('attachment');
      expect(response.body.subarray(0, 5).toString()).toBe('%PDF-');
    }
  });

  test('unknown contract returns 404 before loading report contents', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: ownerId, role: 'associate', organization_id: organizationA, is_active: true }] });
    db.query.mockResolvedValueOnce({ rows: [] });

    const response = await request(app)
      .get(`/api/contracts/${contractId}${reportPath}`)
      .set('Authorization', `Bearer ${jwt.sign({ sub: ownerId }, jwtSecret)}`);

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('CONTRACT_NOT_FOUND');
    expect(db.query).toHaveBeenCalledTimes(2);
  });

  test('unauthenticated request returns 401 without querying the database', async () => {
    const response = await request(app).get(`/api/contracts/${contractId}${reportPath}`);

    expect(response.status).toBe(401);
    expect(db.query).not.toHaveBeenCalled();
  });
});
