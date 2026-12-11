jest.mock('../src/config/db', () => ({ query: jest.fn() }));
jest.mock('../src/config/env', () => ({ jwtSecret: 'evidence-test-key', uploadDir: '' }));
jest.mock('../src/utils/fileValidator', () => ({
  upload: { single: () => (_req, _res, next) => next(), array: () => (_req, _res, next) => next() },
}));

const { promises: fs } = require('node:fs');
const { generateKeyPairSync, randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const path = require('node:path');
const os = require('node:os');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const config = require('../src/config/env');
const db = require('../src/config/db');
const router = require('../src/routes/contracts.routes');
const { loadCheckpointStore } = require('../src/services/checkpointStore');
const { publishNext, auditInventory } = require('../src/services/checkpointPublisher');
const { canonical, sha256, verifyRecords } = require('../src/services/evidenceFormat');
const { createBundle, verifyBundle } = require('../src/services/evidenceBundle');

const contractId = randomUUID();
const snapshotId = randomUUID();
const organizationId = randomUUID();
const authorId = randomUUID();
const partnerId = randomUUID();
const approvalId = randomUUID();
const filename = 'original.pdf';
const pdf = Buffer.from('%PDF-1.5\nFixture');
const at = '2026-01-02T03:04:05.123456Z';
const encode = value => Buffer.from(canonical(value));
const decision = { id: approvalId, contract_id: contractId, snapshot_id: snapshotId, decided_by: partnerId, decision: 'approved', note: 'Reviewed' };
const snapshotBytes = encode({
  format: 'clausify.submission.snapshot.v1', contract: { id: contractId, organization_id: organizationId },
  draft_revision: '3', pending_review_revision: '4', submitted_by: { id: authorId },
  original_pdf: { sha256: sha256(pdf), byte_length: String(pdf.length), artifact: { storage: 'clausify.upload_root.v1', filename } },
  analysis: { coverage: 'not_recorded' },
  findings: [{ text_span: 'Frozen text\n条款' }],
});
const snapshotHash = sha256(snapshotBytes);
let previous = null;
const eventBytes = [
  ['evidence_baseline', null, '3', { service: 'clausify.evidence' }, {}, {}],
  ['review_submitted', '3', '4', { id: authorId, role: 'associate' }, { snapshot_id: snapshotId },
    { snapshot_sha256: snapshotHash, recorded_pdf_sha256: sha256(pdf) }],
  ['partner_decision', '4', '5', { id: partnerId, role: 'partner' }, { snapshot_id: snapshotId, approval_id: approvalId },
    { snapshot_sha256: snapshotHash, decision: 'approved', note_sha256: sha256(Buffer.from(decision.note)) }],
].map(([action, before, after, actor, affected, changes], index) => {
  const bytes = encode({
    format: 'clausify.evidence.event.v1', contract_id: contractId, organization_id: organizationId,
    sequence: String(index + 1), previous_hash: previous, action, actor, affected, changes, recorded_at: at,
    revision_before: before, revision_after: after,
  });
  previous = sha256(bytes);
  return bytes;
});
const input = { contractId, snapshotId, organizationId, snapshotBytes, snapshotHash, draftRevision: '3', pendingRevision: '4', eventBytes, decision };
const outboxRows = eventBytes.map((bytes, index) => ({
  contract_id: contractId, event_sequence: String(index + 1), sequence: String(index + 1), organization_id: organizationId,
  canonical_bytes: bytes, event_hash: sha256(bytes), previous_hash: index ? sha256(eventBytes[index - 1]) : null,
}));
const databaseEvents = outboxRows.map(row => {
  const event = JSON.parse(row.canonical_bytes);
  return { ...event, hash: row.event_hash, bytes: row.canonical_bytes.toString('base64') };
});
const app = express();
app.use('/api/contracts', router);
const url = (kind, snapshot = snapshotId) => `/api/contracts/${contractId}/evidence/${snapshot}/${kind}`;
const auth = id => `Bearer ${jwt.sign({ sub: id }, config.jwtSecret)}`;
const contract = { id: contractId, uploaded_by: authorId, organization_id: organizationId };
const partner = { id: partnerId, organization_id: organizationId, role: 'partner', is_active: true };
const sqlEvidence = {
  snapshot_bytes: snapshotBytes, snapshot_sha256: snapshotHash, draft_revision: '3', pending_revision: '4',
  events: databaseEvents, decision, acknowledged_sequence: '0',
};
const keys = generateKeyPairSync('ed25519');
let temp;
let store;
let env;
const savedEnvironment = {};

beforeEach(async () => {
  db.query.mockReset();
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'clausify-evidence-test-'));
  config.uploadDir = path.join(temp, 'uploads');
  env = {
    CHECKPOINT_STORE_DIR: path.join(temp, 'witness'), CHECKPOINT_STORE_ID: randomUUID(),
    CHECKPOINT_PUBLIC_KEY_FILE: path.join(temp, 'public.pem'), CHECKPOINT_PRIVATE_KEY_FILE: path.join(temp, 'private.pem'),
  };
  await fs.mkdir(env.CHECKPOINT_STORE_DIR, { mode: 0o750 });
  await fs.mkdir(config.uploadDir);
  await fs.writeFile(path.join(config.uploadDir, filename), pdf);
  await fs.writeFile(env.CHECKPOINT_PUBLIC_KEY_FILE, keys.publicKey.export({ type: 'spki', format: 'pem' }));
  await fs.writeFile(env.CHECKPOINT_PRIVATE_KEY_FILE, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  store = await loadCheckpointStore(env, { publisher: true, initialize: true });
  for (const [key, value] of Object.entries(env)) {
    savedEnvironment[key] = process.env[key];
    process.env[key] = value;
  }
  delete process.env.CHECKPOINT_PRIVATE_KEY_FILE;
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (path.dirname(path.resolve(temp)) !== path.resolve(os.tmpdir()) ||
      !path.basename(temp).startsWith('clausify-evidence-test-')) throw new Error('Unexpected evidence fixture path');
  await fs.rm(temp, { recursive: true });
});

async function publishAll() {
  for (const row of outboxRows) await store.publish(contractId, Number(row.sequence), row.event_hash, row.previous_hash);
  return store.readLatest(contractId);
}

function allow(user = partner, submission = sqlEvidence) {
  db.query.mockResolvedValueOnce({ rows: [user] }).mockResolvedValueOnce({ rows: [contract] })
    .mockResolvedValueOnce({ rows: submission ? [submission] : [] });
}

test('authenticates an independent checkpoint and verifies the original PDF through the HTTP route', async () => {
  const receipt = await publishAll();
  allow();
  const res = await request(app).get(url('verify')).set('Authorization', auth(partnerId));
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ state: 'VERIFIED_THROUGH_CHECKPOINT', chain_head: receipt.payload.chain_head });
  expect(res.headers['cache-control']).toBe('no-store');
});

test.each(['verify', 'export'])('rejects cross-tenant and wrong-contract IDs on %s', async kind => {
  allow({ ...partner, organization_id: randomUUID() });
  expect((await request(app).get(url(kind)).set('Authorization', auth(partnerId))).status).toBe(404);
  expect(db.query).toHaveBeenCalledTimes(2);
  db.query.mockReset();
  allow(partner, null);
  const wrongId = randomUUID();
  expect((await request(app).get(url(kind, wrongId)).set('Authorization', auth(partnerId))).status).toBe(404);
  expect(db.query.mock.calls[2][1]).toEqual([contractId, wrongId, partnerId]);
});

test('query-only token cannot request evidence', async () => {
  const token = jwt.sign({ sub: partnerId }, config.jwtSecret);
  expect((await request(app).get(url('export')).query({ token })).status).toBe(401);
  expect(db.query).not.toHaveBeenCalled();
});

test('distinguishes an unanchored stream, a witnessed prefix, and inaccessible storage', async () => {
  allow();
  expect((await request(app).get(url('verify')).set('Authorization', auth(partnerId))).body.state).toBe('PENDING_CHECKPOINT');
  await store.publish(contractId, 1, outboxRows[0].event_hash, null);
  expect(verifyRecords({ ...input, checkpoint: (await store.readLatest(contractId)).payload }).result)
    .toMatchObject({ state: 'PENDING_CHECKPOINT', checkpoint_sequence: '1' });
  allow();
  await fs.rename(env.CHECKPOINT_STORE_DIR, path.join(temp, 'offline-witness'));
  const response = await request(app).get(url('verify')).set('Authorization', auth(partnerId));
  expect(response.status).toBe(503);
  expect(response.body.state).toBe('UNAVAILABLE');
});

test('tampered PDF emits no archive bytes', async () => {
  await fs.writeFile(path.join(config.uploadDir, filename), Buffer.from('%PDF-1.5\nChanged'));
  allow();
  const response = await request(app).get(url('export')).set('Authorization', auth(partnerId));
  expect(response.status).toBe(409);
  expect(response.body.state).toBe('MISMATCH');
  expect(response.headers['content-disposition']).toBeUndefined();
});

test('an acknowledged witness missing from the healthy store fails closed', async () => {
  allow(partner, { ...sqlEvidence, acknowledged_sequence: '1' });
  const response = await request(app).get(url('verify')).set('Authorization', auth(partnerId));
  expect(response.status).toBe(409);
  expect(response.body.state).toBe('MISMATCH');
});

test.each([
  ['modified snapshot', { snapshotBytes: Buffer.from('{}') }],
  ['wrong scope', { organizationId: randomUUID() }],
  ['wrong snapshot ID', { snapshotId: randomUUID() }],
  ['modified decision note', { decision: { ...decision, note: 'disputed' } }],
  ['reordered events', { eventBytes: [eventBytes[1], eventBytes[0], eventBytes[2]] }],
  ['missing event', { eventBytes: [eventBytes[0], eventBytes[2]] }],
  ['truncated events', { eventBytes: eventBytes.slice(0, 2), decision: null }],
  ['rewritten head', { eventBytes: [...eventBytes.slice(0, 2), encode({ ...JSON.parse(eventBytes[2]), recorded_at: '2026-02-05T03:04:05.123456Z' })] }],
])('fails closed for %s', async (_label, mutation) => {
  const checkpoint = (await publishAll()).payload;
  expect(() => verifyRecords({ ...input, ...mutation, checkpoint })).toThrow();
});

test('independent inventory detects a witnessed stream completely deleted from PostgreSQL', async () => {
  await publishAll();
  const report = jest.fn();
  expect(await auditInventory({ query: jest.fn().mockResolvedValue({ rows: [] }) }, store, report)).toBe(1);
  expect(report).toHaveBeenCalledWith({ state: 'MISMATCH', stream_id: contractId, sequence: '3' });
  expect(await auditInventory({ query: jest.fn().mockResolvedValue({ rows: outboxRows }) }, store, report)).toBe(0);
});

test('a lost DB acknowledgement rolls back, and retry reuses the exact original receipt', async () => {
  const first = outboxRows[0];
  let fail = true;
  const client = {
    release: jest.fn(),
    query: jest.fn(async sql => {
      if (sql.includes('SKIP LOCKED')) return { rows: [first] };
      if (sql.includes('SET delivered_at') && fail) throw new Error('Connection lost before ack');
      return { rows: [] };
    }),
  };
  const pool = { connect: async () => client };
  await expect(publishNext(pool, store)).rejects.toThrow('Connection lost');
  expect(client.query).toHaveBeenCalledWith('ROLLBACK');
  const original = await store.readLatest(contractId);
  fail = false;
  expect(await publishNext(pool, store)).toMatchObject({ state: 'PUBLISHED' });
  expect(await store.readLatest(contractId)).toEqual(original);
  expect(client.release).toHaveBeenCalledTimes(2);
  await expect(store.publish(contractId, 1, 'd'.repeat(64), null)).rejects.toMatchObject({ state: 'MISMATCH' });
});

test('portable archive is deterministic and verifies offline with an independent receipt', async () => {
  const receipt = await publishAll();
  const verified = verifyRecords({ ...input, checkpoint: receipt.payload });
  async function getBundle() {
    const chunks = [];
    for await (const chunk of createBundle(input, verified, receipt.envelope, Readable.from([pdf]))) chunks.push(chunk);
    return Buffer.concat(chunks);
  }
  const bytes = await getBundle();
  expect(await getBundle()).toEqual(bytes);
  allow();
  const exported = await request(app).get(url('export')).set('Authorization', auth(partnerId))
    .buffer(true).parse((res, callback) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk)).on('end', () => callback(null, Buffer.concat(chunks)));
    });
  expect(exported.status).toBe(200);
  expect(exported.body).toEqual(bytes);
  const archive = path.join(temp, 'evidence.tar');
  await fs.writeFile(archive, bytes);
  expect(await verifyBundle(archive, receipt.envelope, keys.publicKey, env.CHECKPOINT_STORE_ID)).toEqual(verified.result);
  const untrustedKey = generateKeyPairSync('ed25519').publicKey;
  await expect(verifyBundle(archive, receipt.envelope, untrustedKey, env.CHECKPOINT_STORE_ID)).rejects.toThrow('Untrusted');
  const altered = Buffer.from(bytes);
  altered[bytes.indexOf(pdf) + pdf.length - 1] ^= 1;
  await fs.writeFile(archive, altered);
  await expect(verifyBundle(archive, receipt.envelope, keys.publicKey, env.CHECKPOINT_STORE_ID)).rejects.toThrow('artifact hash');
  altered.write('../escape.json', 0, 'ascii');
  await fs.writeFile(archive, altered);
  await expect(verifyBundle(archive, receipt.envelope, keys.publicKey, env.CHECKPOINT_STORE_ID)).rejects.toThrow('unsafe header');
});
