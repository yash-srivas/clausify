jest.mock('../src/config/db', () => ({ query: jest.fn() }));
jest.mock('../src/config/env', () => ({ jwtSecret: 'file-integrity-test-key' }));
jest.mock('../src/utils/fileValidator', () => ({
  upload: {
    single: () => (req, res, next) => next(),
    array: () => (req, res, next) => next(),
  },
}));

const { createHash } = require('crypto');
const { promises: fs } = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const PDFDocument = require('pdfkit');
const request = require('supertest');
const db = require('../src/config/db');
const config = require('../src/config/env');
const contractsRouter = require('../src/routes/contracts.routes');
const errorHandler = require('../src/middleware/errorHandler');
const { withVerifiedContractPdf, verifiedContractPdfLength } = require('../src/utils/verifiedContractPdf');

const app = express();
app.use('/api/contracts', contractsRouter);
app.use(errorHandler);

const contractId = '7e27bb49-67a8-4d65-a2f2-6fb779efaf11';
const organizationId = '7b30b7c8-2eb3-4a2f-bf02-d28b393c73ad';
const owner = { id: 'owner', role: 'associate', organization_id: organizationId, is_active: true };
const filename = 'contract.pdf';
let fixtureDir;
let pdf;
let fileHash;
let uploadedPath;

beforeAll(async () => {
  const document = new PDFDocument({ compress: false });
  document.text('Contract text. '.repeat(3000));
  document.end();
  const chunks = [];
  for await (const chunk of document) chunks.push(chunk);
  pdf = Buffer.concat(chunks);
  fileHash = createHash('sha256').update(pdf).digest('hex');
});

beforeEach(async () => {
  db.query.mockReset();
  fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clausify-file-test-'));
  jest.spyOn(os, 'tmpdir').mockReturnValue(fixtureDir);
  config.uploadDir = path.join(fixtureDir, 'uploads');
  await fs.mkdir(config.uploadDir);
  uploadedPath = path.join(config.uploadDir, filename);
  await fs.writeFile(uploadedPath, pdf);
});

afterEach(async () => {
  jest.restoreAllMocks();
  await fs.rm(fixtureDir, { recursive: true, force: true });
});

function requestFile(overrides = {}, user = owner) {
  db.query.mockResolvedValueOnce({ rows: [user] });
  db.query.mockResolvedValueOnce({ rows: [{
    id: contractId,
    organization_id: organizationId,
    uploaded_by: owner.id,
    file_path: uploadedPath,
    file_hash: fileHash,
    original_filename: 'Agreement.pdf',
    ...overrides,
  }] });
  return request(app)
    .get(`/api/contracts/${contractId}/file`)
    .set('Authorization', `Bearer ${jwt.sign({ sub: user.id }, config.jwtSecret)}`);
}

function expectFileError(response, status, code) {
  expect(response.status).toBe(status);
  expect(response.body).toMatchObject({ error: { code } });
  expect(response.headers['content-type']).toContain('application/json');
  expect(response.headers['content-disposition']).toBeUndefined();
  expect(response.text).not.toContain('%PDF-');
}

async function expectSnapshotCleanup() {
  expect((await fs.readdir(fixtureDir)).filter((name) => name.startsWith('clausify-pdf-'))).toEqual([]);
}

test('streams the exact verified PDF from an absolute upload path', async () => {
  const response = await requestFile();

  expect(pdf.length).toBeGreaterThan(64 * 1024);
  expect(response.status).toBe(200);
  expect(response.headers['content-type']).toBe('application/pdf');
  expect(response.headers['content-disposition']).toBe('inline; filename="Agreement.pdf"');
  expect(response.headers['content-length']).toBe(String(pdf.length));
  expect(response.body.equals(pdf)).toBe(true);
});

test('submission metadata reads byte length only after verifying the original PDF', async () => {
  await expect(verifiedContractPdfLength(uploadedPath, fileHash)).resolves.toBe(String(pdf.length));
  await expect(verifiedContractPdfLength(uploadedPath, '0'.repeat(64))).rejects.toMatchObject({ code: 'CONTRACT_FILE_INTEGRITY_ERROR' });
  await expectSnapshotCleanup();
});

test('resolves a stored filename relative to the upload directory', async () => {
  const response = await requestFile({ file_path: filename });
  expect(response.status).toBe(200);
  expect(response.body.equals(pdf)).toBe(true);
});

test('preserves working-directory-relative paths from a relative Multer upload directory', async () => {
  const relativeUploadDir = await fs.mkdtemp(path.join(process.cwd(), '.clausify-upload-test-'));
  const fixturePath = path.join(relativeUploadDir, filename);
  try {
    await fs.writeFile(fixturePath, pdf);
    config.uploadDir = path.basename(relativeUploadDir);
    const response = await requestFile({ file_path: path.join(config.uploadDir, filename) });
    expect(response.status).toBe(200);
    expect(response.body.equals(pdf)).toBe(true);
  } finally {
    await fs.unlink(fixturePath);
    await fs.rmdir(relativeUploadDir);
  }
});

test('returns 404 for a missing original instead of a sample PDF', async () => {
  await fs.unlink(uploadedPath);
  expectFileError(await requestFile(), 404, 'FILE_NOT_FOUND_ON_DISK');
});

test('rejects modified PDF bytes and removes the temporary snapshot', async () => {
  const modified = Buffer.from(pdf);
  modified[modified.length - 2] ^= 1;
  await fs.writeFile(uploadedPath, modified);

  expectFileError(await requestFile(), 409, 'CONTRACT_FILE_INTEGRITY_ERROR');
  await expectSnapshotCleanup();
});

test.each(['0'.repeat(64), null, 'invalid'])('rejects a wrong or unavailable stored digest (%s)', async (storedHash) => {
  expectFileError(await requestFile({ file_hash: storedHash }), 409, 'CONTRACT_FILE_INTEGRITY_ERROR');
  await expectSnapshotCleanup();
});

test('rejects a corrupt PDF header even when the digest matches', async () => {
  const corrupt = Buffer.from('invalid PDF content');
  await fs.writeFile(uploadedPath, corrupt);
  const corruptHash = createHash('sha256').update(corrupt).digest('hex');

  expectFileError(await requestFile({ file_hash: corruptHash }), 409, 'CONTRACT_FILE_INTEGRITY_ERROR');
});

test('rejects traversal even if the normalized path points to a valid upload', async () => {
  const traversal = `${config.uploadDir}${path.sep}nested${path.sep}..${path.sep}${filename}`;
  expectFileError(await requestFile({ file_path: traversal }), 409, 'UNSAFE_CONTRACT_FILE_PATH');
});

test('rejects an absolute path in a sibling directory with a matching prefix', async () => {
  const sibling = `${config.uploadDir}-other`;
  await fs.mkdir(sibling);
  const outsidePath = path.join(sibling, filename);
  await fs.writeFile(outsidePath, pdf);

  expectFileError(await requestFile({ file_path: outsidePath }), 409, 'UNSAFE_CONTRACT_FILE_PATH');
});

test('rejects an upload path through a directory link', async () => {
  const outside = path.join(fixtureDir, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, filename), pdf);
  const link = path.join(config.uploadDir, 'link');
  await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');

  expectFileError(await requestFile({ file_path: path.join(link, filename) }), 409, 'UNSAFE_CONTRACT_FILE_PATH');
});

test('rejects a hard-linked upload entry', async () => {
  await fs.link(uploadedPath, path.join(fixtureDir, filename));
  expectFileError(await requestFile(), 409, 'UNSAFE_CONTRACT_FILE_PATH');
});

test('rejects a symbolic-link entry before opening the file', async () => {
  const lstat = jest.spyOn(fs, 'lstat').mockResolvedValueOnce({ isFile: () => false });
  const open = jest.spyOn(fs, 'open');

  expectFileError(await requestFile(), 409, 'UNSAFE_CONTRACT_FILE_PATH');
  expect(lstat).toHaveBeenCalledTimes(1);
  expect(open).not.toHaveBeenCalled();
});

test('rejects an upload replaced between the directory check and opening the file', async () => {
  const open = fs.open;
  jest.spyOn(fs, 'open').mockImplementationOnce(async (filePath, flags) => {
    await fs.rename(uploadedPath, path.join(config.uploadDir, 'prior.pdf'));
    await fs.writeFile(uploadedPath, pdf);
    return open(filePath, flags);
  });

  expectFileError(await requestFile(), 409, 'UNSAFE_CONTRACT_FILE_PATH');
});

test.each([
  ['cross-tenant Partner', { ...owner, role: 'partner', organization_id: 'different-org' }, 404, 'CONTRACT_NOT_FOUND'],
  ['same-tenant Associate non-owner', { ...owner, id: 'another-associate' }, 403, 'FORBIDDEN'],
])('rejects an unauthorized %s before accessing storage', async (label, user, status, code) => {
  const lstat = jest.spyOn(fs, 'lstat');
  const realpath = jest.spyOn(fs, 'realpath');

  expectFileError(await requestFile({}, user), status, code);
  expect(lstat).not.toHaveBeenCalled();
  expect(realpath).not.toHaveBeenCalled();
});

test('rejects missing authentication before querying the database', async () => {
  const response = await request(app).get(`/api/contracts/${contractId}/file`);
  expectFileError(response, 401, 'UNAUTHORIZED');
  expect(db.query).not.toHaveBeenCalled();
});

test('serves only the verified snapshot even if the source is overwritten before streaming', async () => {
  await withVerifiedContractPdf(uploadedPath, fileHash, async (stream, size) => {
    await fs.writeFile(uploadedPath, 'replacement');
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(size).toBe(BigInt(pdf.length));
    expect(Buffer.concat(chunks).equals(pdf)).toBe(true);
  });
  await expectSnapshotCleanup();
});
