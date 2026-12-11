jest.mock('../src/config/db', () => ({ query: jest.fn(), getClient: jest.fn() }));
jest.mock('../src/config/env', () => ({
  jwtSecret: 'agent-workflow-test-key',
  uploadDir: require('node:os').tmpdir(),
  maxUploadMb: 20,
}));
jest.mock('../src/services/aiClient', () => ({
  ingestContract: jest.fn(),
  analyzeContract: jest.fn(),
  rewriteClause: jest.fn(),
  embedTemplate: jest.fn(),
  runAgentReview: jest.fn(),
}));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const db = require('../src/config/db');
const { jwtSecret } = require('../src/config/env');
const aiClient = require('../src/services/aiClient');
const contractRoutes = require('../src/routes/contracts.routes');
const errorHandler = require('../src/middleware/errorHandler');

const app = express();
app.use(express.json());
app.use('/api/contracts', contractRoutes);
app.use(errorHandler);

const contractId = '4e27bb49-67a8-4d65-a2f2-6fb779efaf11';
const associate = { id: 'assoc-1', name: 'Associate A', email: 'a@demo.com', role: 'associate', organization_id: 'org-1', is_active: true };
const otherAssociate = { id: 'assoc-2', name: 'Associate B', email: 'b@demo.com', role: 'associate', organization_id: 'org-1', is_active: true };

function tokenFor(user) {
  return jwt.sign({ sub: user.id }, jwtSecret);
}

beforeEach(() => {
  jest.clearAllMocks();
});

test('POST /api/contracts/:id/agent-review executes agentic workflow for authorized owner', async () => {
  db.query
    .mockResolvedValueOnce({ rows: [associate] }) // auth middleware
    .mockResolvedValueOnce({ rows: [{ id: contractId, uploaded_by: associate.id, organization_id: 'org-1', status: 'in_review' }] });

  aiClient.runAgentReview.mockResolvedValueOnce({
    status: 'awaiting_human_review',
    requires_human_approval: true,
    human_checkpoint: 'associate_sign_and_partner_approve',
    overall_risk_score: 72,
    risk_band: 'HIGH',
    findings: [],
    guardrails: { verbatim_threshold: 0.95, steps_used: 4 },
    agent_trace: [{ step: 1, phase: 'plan', tool: 'plan_clause_audit', status: 'ok' }],
  });

  const res = await request(app)
    .post(`/api/contracts/${contractId}/agent-review`)
    .set('Authorization', `Bearer ${tokenFor(associate)}`)
    .send({ posture: 'firm', categories: ['liability'] });

  expect(res.status).toBe(200);
  expect(res.body.requires_human_approval).toBe(true);
  expect(res.body.risk_band).toBe('HIGH');
  expect(aiClient.runAgentReview).toHaveBeenCalledWith({
    contractId,
    categories: ['liability'],
    posture: 'firm',
  });
});

test('POST /api/contracts/:id/agent-review blocks another associate from accessing contract', async () => {
  db.query
    .mockResolvedValueOnce({ rows: [otherAssociate] })
    .mockResolvedValueOnce({ rows: [{ id: contractId, uploaded_by: associate.id, organization_id: 'org-1', status: 'in_review' }] });

  const res = await request(app)
    .post(`/api/contracts/${contractId}/agent-review`)
    .set('Authorization', `Bearer ${tokenFor(otherAssociate)}`)
    .send({ posture: 'balanced' });

  expect(res.status).toBe(403);
  expect(aiClient.runAgentReview).not.toHaveBeenCalled();
});
