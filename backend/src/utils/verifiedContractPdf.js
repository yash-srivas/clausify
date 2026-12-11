const { constants, promises: fs } = require('fs');
const { createHash } = require('crypto');
const os = require('os');
const path = require('path');
const config = require('../config/env');
const { MAGIC, decryptBuffer } = require('./fileEncryption');

function fileError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function unsafePath() {
  return fileError(409, 'UNSAFE_CONTRACT_FILE_PATH', 'Contract PDF has an invalid storage location');
}

function integrityError() {
  return fileError(409, 'CONTRACT_FILE_INTEGRITY_ERROR', 'Contract PDF failed integrity verification');
}

async function openUpload(filePath) {
  if (typeof filePath !== 'string' || filePath.split(/[\\/]/).includes('..')) throw unsafePath();

  // Multer stores flat files and can return either an absolute or a working-directory-relative path.
  const filename = path.basename(filePath);
  const uploadDir = path.resolve(config.uploadDir);
  if (!/^[a-z0-9_-][a-z0-9_.-]*\.pdf$/i.test(filename) ||
      /^(con|prn|aux|nul|com[0-9]|lpt[0-9])\./i.test(filename) ||
      (filePath !== filename && path.relative(uploadDir, path.resolve(filePath)) !== filename)) {
    throw unsafePath();
  }

  let file;
  try {
    const root = await fs.realpath(uploadDir);
    const candidate = path.join(root, filename);
    const entry = await fs.lstat(candidate, { bigint: true });
    if (!entry.isFile() || entry.nlink !== 1n) throw unsafePath();

    // On platforms without O_NOFOLLOW, check the opened handle against the directory entry.
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
    file = await fs.open(candidate, flags);
    const stat = await file.stat({ bigint: true });
    const resolved = await fs.realpath(candidate);
    if (!stat.isFile() || stat.nlink !== 1n || entry.dev !== stat.dev || entry.ino !== stat.ino ||
        path.relative(candidate, resolved) !== '') {
      throw unsafePath();
    }
    return { file, size: stat.size };
  } catch (err) {
    if (file) await file.close();
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      throw fileError(404, 'FILE_NOT_FOUND_ON_DISK', 'PDF file is missing on server storage');
    }
    if (err.code === 'ELOOP') throw unsafePath();
    throw err;
  }
}

async function withVerifiedSnapshot(filePath, expectedHash, useSnapshot, expectedLength) {
  let source;
  let directory;
  let snapshotPath;
  let snapshot;
  try {
    const upload = await openUpload(filePath);
    source = upload.file;
    if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedHash)) throw integrityError();

    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clausify-pdf-'));
    snapshotPath = path.join(directory, 'verified.pdf');
    snapshot = await fs.open(snapshotPath, 'wx+', 0o600);

    const chunks = [];
    let rawSize = 0n;
    for await (const chunk of source.createReadStream({ autoClose: false })) {
      rawSize += BigInt(chunk.length);
      if (rawSize > upload.size) throw integrityError();
      chunks.push(chunk);
    }
    if (rawSize !== upload.size) throw integrityError();

    let plaintext = Buffer.concat(chunks);
    if (plaintext.length >= MAGIC.length && plaintext.subarray(0, MAGIC.length).equals(MAGIC)) {
      try {
        plaintext = decryptBuffer(plaintext);
      } catch {
        throw integrityError();
      }
    }

    const size = BigInt(plaintext.length);
    if (expectedLength !== undefined && size !== expectedLength) throw integrityError();
    await snapshot.writeFile(plaintext);
    const hash = createHash('sha256').update(plaintext).digest('hex');

    const header = plaintext.subarray(0, 5);
    if (header.toString() !== '%PDF-' || hash !== expectedHash.toLowerCase()) {
      throw integrityError();
    }
    await source.close();
    source = null;

    return await useSnapshot(snapshot, size);
  } catch (err) {
    if (err.status) throw err;
    throw fileError(503, 'CONTRACT_FILE_STORAGE_UNAVAILABLE', 'Contract PDF storage is unavailable');
  } finally {
    if (source) await source.close().catch(() => {});
    if (snapshot) {
      await snapshot.close().catch(() => {});
      await fs.unlink(snapshotPath).catch(() => {});
    }
    if (directory) await fs.rmdir(directory).catch(() => {});
  }
}

function withVerifiedContractPdf(filePath, expectedHash, send, expectedLength) {
  // Stream the same private snapshot only after validation, without reopening either path.
  return withVerifiedSnapshot(filePath, expectedHash, (snapshot, size) =>
    send(snapshot.createReadStream({ start: 0, autoClose: false }), size), expectedLength);
}

function verifiedContractPdfLength(filePath, expectedHash, expectedLength) {
  return withVerifiedSnapshot(filePath, expectedHash, (_snapshot, size) => size.toString(), expectedLength);
}

module.exports = { withVerifiedContractPdf, verifiedContractPdfLength };
