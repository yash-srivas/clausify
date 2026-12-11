const { constants, promises: fs } = require('node:fs');
const path = require('node:path');
const { createPublicKey, createPrivateKey, randomUUID, sign, verify } = require('node:crypto');
const { UUID, SHA, MAX_EVENTS, EvidenceError, canonical, parseCanonical, requireEvidence } = require('./evidenceFormat');

const STORE_FORMAT = 'clausify.checkpoint.store.v1';
const RECEIPT_FORMAT = 'clausify.checkpoint.receipt.v1';
const MAX_RECEIPT = 4096;
const STAGING = /^\.stage-[0-9a-f-]{36}$/;

function unavailable() {
  return new EvidenceError('Independent checkpoint store is unavailable', 'UNAVAILABLE');
}

async function readSmall(filename) {
  const entry = await fs.lstat(filename, { bigint: true });
  requireEvidence(entry.isFile() && entry.size <= BigInt(MAX_RECEIPT), 'Invalid checkpoint file');
  const file = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const stat = await file.stat({ bigint: true });
    requireEvidence(stat.isFile() && stat.dev === entry.dev && stat.ino === entry.ino, 'Checkpoint file changed');
    const bytes = Buffer.alloc(MAX_RECEIPT + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    requireEvidence(length <= MAX_RECEIPT, 'Checkpoint file exceeds the size limit');
    return bytes.subarray(0, length);
  } finally {
    await file.close();
  }
}

function authenticate(envelope, key, storeId, format) {
  const { payload, signature } = envelope || {};
  requireEvidence(payload && Object.keys(envelope).length === 2 && payload.format === format &&
    payload.store_id === storeId && typeof signature === 'string' &&
    /^[A-Za-z0-9+/]{86}==$/.test(signature), 'Invalid checkpoint envelope');
  const bytes = Buffer.from(signature, 'base64');
  requireEvidence(bytes.toString('base64') === signature &&
    verify(null, canonical(payload), key, bytes), 'Untrusted checkpoint signature');
  return payload;
}

function verifyReceipt(envelope, key, storeId, streamId) {
  const payload = authenticate(envelope, key, storeId, RECEIPT_FORMAT);
  requireEvidence(Object.keys(payload).length === 6 && UUID.test(payload.stream_id) &&
    payload.stream_id === streamId && typeof payload.sequence === 'string' &&
    /^[1-9][0-9]{0,3}$/.test(payload.sequence) && Number(payload.sequence) <= MAX_EVENTS &&
    SHA.test(payload.chain_head) && typeof payload.timestamp === 'string' &&
    Number.isFinite(Date.parse(payload.timestamp)) &&
    new Date(payload.timestamp).toISOString() === payload.timestamp, 'Invalid checkpoint receipt');
  return payload;
}

async function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const handle = await fs.open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeOnce(filename, bytes) {
  const directory = path.dirname(filename);
  const temporary = path.join(directory, `.stage-${randomUUID()}`);
  const handle = await fs.open(temporary, 'wx', 0o640);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.link(temporary, filename);
    await syncDirectory(directory);
  } finally {
    await fs.unlink(temporary);
  }
}

async function checkDirectory(directory) {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || path.relative(directory, await fs.realpath(directory)) ||
      (process.platform !== 'win32' && (stat.mode & 0o027))) throw unavailable();
}

function signed(payload, privateKey) {
  return { payload, signature: sign(null, canonical(payload), privateKey).toString('base64') };
}

async function loadCheckpointStore(env = process.env, { publisher = false, initialize = false } = {}) {
  const root = env.CHECKPOINT_STORE_DIR;
  const storeId = env.CHECKPOINT_STORE_ID;
  const publicFile = env.CHECKPOINT_PUBLIC_KEY_FILE;
  const privateFile = env.CHECKPOINT_PRIVATE_KEY_FILE;
  if (!root || !path.isAbsolute(root) || !UUID.test(storeId) ||
      !publicFile || !path.isAbsolute(publicFile) ||
      (publisher && (!privateFile || !path.isAbsolute(privateFile))) || (initialize && !publisher)) {
    throw unavailable();
  }
  let publicKey;
  let privateKey;
  try {
    await checkDirectory(path.resolve(root));
    publicKey = createPublicKey(await readSmall(publicFile));
    if (publicKey.asymmetricKeyType !== 'ed25519') throw unavailable();
    if (publisher) {
      const keyStat = await fs.lstat(privateFile);
      if (process.platform !== 'win32' && (keyStat.mode & 0o077)) throw unavailable();
      privateKey = createPrivateKey(await readSmall(privateFile));
      if (!createPublicKey(privateKey).equals(publicKey)) throw unavailable();
    }
  } catch {
    throw unavailable();
  }
  const marker = path.join(root, 'store.json');
  if (initialize) {
    for await (const entry of await fs.opendir(root)) {
      if (entry) throw new EvidenceError('Checkpoint store initialization requires an empty directory');
    }
    await writeOnce(marker, canonical(signed({ format: STORE_FORMAT, store_id: storeId }, privateKey)));
  }

  async function checkMarker() {
    await checkDirectory(path.resolve(root));
    const payload = authenticate(parseCanonical(await readSmall(marker)), publicKey, storeId, STORE_FORMAT);
    requireEvidence(Object.keys(payload).length === 2, 'Invalid checkpoint store marker');
  }

  async function access(read) {
    try {
      await checkMarker();
      return await read();
    } catch (error) {
      if (error instanceof EvidenceError) throw error;
      throw unavailable();
    }
  }

  function streamDirectory(streamId) {
    requireEvidence(typeof streamId === 'string' && UUID.test(streamId), 'Invalid checkpoint stream ID');
    return path.join(root, streamId);
  }

  function receiptPath(directory, sequence) {
    return path.join(directory, `${String(sequence).padStart(4, '0')}.json`);
  }

  async function readReceipt(directory, streamId, sequence) {
    const envelope = parseCanonical(await readSmall(receiptPath(directory, sequence)));
    const payload = verifyReceipt(envelope, publicKey, storeId, streamId);
    requireEvidence(payload.sequence === String(sequence), 'Checkpoint receipt sequence is invalid');
    return { envelope, payload };
  }

  async function latest(streamId) {
    const directory = streamDirectory(streamId);
    try {
      await checkDirectory(directory);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const seen = new Set();
    for await (const entry of await fs.opendir(directory)) {
      if (STAGING.test(entry.name)) continue;
      requireEvidence(/^[0-9]{4}\.json$/.test(entry.name) && entry.isFile(), 'Invalid checkpoint inventory entry');
      const sequence = Number(entry.name.slice(0, 4));
      requireEvidence(sequence >= 1 && sequence <= MAX_EVENTS, 'Invalid checkpoint inventory sequence');
      seen.add(sequence);
    }
    if (seen.size === 0) return null;
    requireEvidence(Math.max(...seen) === seen.size, 'Checkpoint inventory contains a missing sequence');
    return readReceipt(directory, streamId, seen.size);
  }

  await access(async () => {});
  return {
    readLatest: streamId => access(() => latest(streamId)),
    readAt: (streamId, sequence) => access(async () => {
      requireEvidence(Number.isInteger(sequence) && sequence >= 1 && sequence <= MAX_EVENTS, 'Invalid checkpoint sequence');
      const directory = streamDirectory(streamId);
      await checkDirectory(directory);
      return readReceipt(directory, streamId, sequence);
    }),
    async *streams() {
      await access(async () => {});
      for await (const entry of await fs.opendir(root)) {
        if (entry.name === 'store.json' || STAGING.test(entry.name)) continue;
        requireEvidence(entry.isDirectory() && UUID.test(entry.name), 'Invalid checkpoint inventory stream');
        yield entry.name;
      }
    },
    publish: (streamId, sequence, chainHead, previousHash) => access(async () => {
      if (!privateKey) throw unavailable();
      requireEvidence(Number.isInteger(sequence) && sequence >= 1 && sequence <= MAX_EVENTS &&
        SHA.test(chainHead) && (sequence === 1 ? previousHash === null : SHA.test(previousHash)),
      'Invalid checkpoint publication input');
      const directory = streamDirectory(streamId);
      await fs.mkdir(directory, { mode: 0o750 }).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
      await checkDirectory(directory);
      // A retried publisher can encounter an already durable receipt following a lost DB commit.
      const prior = sequence === 1 ? null : (await readReceipt(directory, streamId, sequence - 1)).payload;
      requireEvidence((prior?.chain_head ?? null) === previousHash, 'Publication does not extend the witnessed chain');
      const filename = receiptPath(directory, sequence);
      const envelope = signed({
        format: RECEIPT_FORMAT, store_id: storeId, stream_id: streamId,
        sequence: String(sequence), chain_head: chainHead, timestamp: new Date().toISOString(),
      }, privateKey);
      await writeOnce(filename, canonical(envelope)).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
      // Also sync before acknowledging a receipt recovered after an interrupted write.
      await syncDirectory(directory);
      await syncDirectory(root);
      const existing = await readReceipt(directory, streamId, sequence);
      requireEvidence(existing.payload.chain_head === chainHead, 'Published checkpoint conflicts with existing receipt');
      return existing;
    }),
  };
}

module.exports = { loadCheckpointStore, verifyReceipt, readSmall };
