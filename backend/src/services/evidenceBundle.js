const { constants, promises: fs } = require('node:fs');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { MAX_PDF, MAX_METADATA, canonical, parseCanonical, requireEvidence, sha256, verifyRecords } = require('./evidenceFormat');
const { verifyReceipt } = require('./checkpointStore');

const FORMAT = 'clausify.evidence.bundle.v1';
const SIGNED_FORMAT = 'clausify.evidence.bundle.v2';
const SIGNATURE_NAME = 'associate-signature.json';
const NAMES = ['manifest.json', 'snapshot.json', 'events.jsonl', 'decision.json', 'checkpoint.json', 'verification.json', 'original.pdf'];
const BLOCK = 512;
const NEWLINE = Buffer.from('\n');

const encode = value => Buffer.from(canonical(value));
const descriptor = bytes => ({ length: String(bytes.length), sha256: sha256(bytes) });
const padding = size => (BLOCK - size % BLOCK) % BLOCK;

function header(name, size) {
  const block = Buffer.alloc(BLOCK);
  const put = (text, offset) => block.write(text, offset, 'ascii');
  put(name, 0);
  put('0000600', 100);
  put('0000000', 108);
  put('0000000', 116);
  put(size.toString(8).padStart(11, '0'), 124);
  put('00000000000', 136);
  block.fill(32, 148, 156);
  put('0', 156);
  put('ustar\0', 257);
  put('00', 263);
  put(block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  return block;
}

function createBundle(input, verified, receipt, pdfStream) {
  const names = [...NAMES];
  const pdfDescriptor = { sha256: verified.pdf.sha256, length: verified.pdf.byte_length };
  const metadata = [
    input.snapshotBytes,
    Buffer.concat(input.eventBytes.flatMap(bytes => [bytes, NEWLINE])),
    encode(input.decision),
    encode(receipt),
    encode(verified.result),
  ];
  if (input.signingBytes) {
    names.splice(-1, 0, SIGNATURE_NAME);
    metadata.push(input.signingBytes);
  }
  requireEvidence(metadata.reduce((total, bytes) => total + bytes.length, 0) <= MAX_METADATA, 'Evidence bundle exceeds the metadata budget');
  const descriptors = Object.fromEntries(metadata.map((bytes, index) => [names[index + 1], descriptor(bytes)]));
  descriptors['original.pdf'] = pdfDescriptor;
  const manifest = encode({
    format: input.signingBytes ? SIGNED_FORMAT : FORMAT, contract_id: input.contractId,
    organization_id: input.organizationId, snapshot_id: input.snapshotId,
    snapshot_sha256: input.snapshotHash, draft_revision: input.draftRevision, pending_revision: input.pendingRevision,
    artifacts: descriptors,
  });
  return Readable.from((async function* () {
    const members = [manifest, ...metadata];
    for (const [index, bytes] of members.entries()) {
      yield header(names[index], bytes.length);
      yield bytes;
      yield Buffer.alloc(padding(bytes.length));
    }
    const length = Number(pdfDescriptor.length);
    yield header('original.pdf', length);
    yield* pdfStream;
    yield Buffer.alloc(padding(length) + 2 * BLOCK);
  })(), { objectMode: false });
}

async function verifyBundle(filename, trustedReceipt, publicKey, storeId) {
  requireEvidence(publicKey?.asymmetricKeyType === 'ed25519' && (await fs.lstat(filename)).isFile(),
    'Offline verification requires a trusted Ed25519 key and a regular archive file');
  const file = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  let position = 0;
  async function read(length) {
    const bytes = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await file.read(bytes, offset, length - offset, position);
      requireEvidence(bytesRead > 0, 'Truncated evidence archive');
      offset += bytesRead;
      position += bytesRead;
    }
    return bytes;
  }
  try {
    requireEvidence((await file.stat()).isFile(), 'Evidence archive must be a regular file');
    const members = Object.create(null);
    const descriptors = Object.create(null);
    const names = [...NAMES];
    let manifest;
    let metadataRemaining = MAX_METADATA + 8192;
    for (const name of names) {
      const actualHeader = await read(BLOCK);
      const encodedSize = actualHeader.toString('ascii', 124, 135);
      requireEvidence(/^[0-7]{11}$/.test(encodedSize), 'Invalid archive member size');
      const size = Number.parseInt(encodedSize, 8);
      requireEvidence(actualHeader.equals(header(name, size)), 'Unexpected archive member or unsafe header');
      if (name === 'original.pdf') {
        requireEvidence(size >= 5 && size <= MAX_PDF, 'Original PDF exceeds the archive size budget');
        const magic = await read(5);
        requireEvidence(magic.equals(Buffer.from('%PDF-')), 'Invalid PDF header');
        const hash = createHash('sha256').update(magic);
        for (let remaining = size - 5; remaining > 0;) {
          const bytes = await read(Math.min(remaining, 64 * 1024));
          hash.update(bytes);
          remaining -= bytes.length;
        }
        descriptors[name] = { length: String(size), sha256: hash.digest('hex') };
      } else {
        metadataRemaining -= size;
        requireEvidence(metadataRemaining >= 0 && (name !== 'manifest.json' || size <= 8192), 'Archive metadata exceeds the size budget');
        members[name] = await read(size);
        if (name === 'manifest.json') {
          manifest = parseCanonical(members[name]);
          requireEvidence([FORMAT, SIGNED_FORMAT].includes(manifest?.format), 'Invalid evidence bundle format');
          if (manifest.format === SIGNED_FORMAT) names.splice(-1, 0, SIGNATURE_NAME);
        } else {
          descriptors[name] = descriptor(members[name]);
        }
      }
      requireEvidence((await read(padding(size))).every(byte => byte === 0), 'Invalid archive padding');
    }
    requireEvidence((await read(2 * BLOCK)).every(byte => byte === 0) && position === (await file.stat()).size, 'Unexpected archive tail');
    requireEvidence(Object.keys(manifest).length === 8 &&
      canonical(manifest.artifacts) === canonical(descriptors), 'Evidence manifest or artifact hash mismatch');
    const embeddedReceipt = parseCanonical(members['checkpoint.json']);
    const checkpoint = verifyReceipt(trustedReceipt, publicKey, storeId, manifest.contract_id);
    if (embeddedReceipt) verifyReceipt(embeddedReceipt, publicKey, storeId, manifest.contract_id);

    const eventBytes = [];
    const events = members['events.jsonl'];
    for (let start = 0; start < events.length;) {
      const end = events.indexOf(10, start);
      requireEvidence(end > start && eventBytes.length < 8192 && end - start <= 262144, 'Invalid canonical event stream');
      eventBytes.push(events.subarray(start, end));
      start = end + 1;
    }
    const input = {
      contractId: manifest.contract_id, organizationId: manifest.organization_id, snapshotId: manifest.snapshot_id,
      snapshotBytes: members['snapshot.json'], snapshotHash: manifest.snapshot_sha256, draftRevision: manifest.draft_revision,
      pendingRevision: manifest.pending_revision, eventBytes, decision: parseCanonical(members['decision.json']),
      signingBytes: members[SIGNATURE_NAME],
    };
    const verified = verifyRecords({ ...input, checkpoint });
    const atExport = verifyRecords({ ...input, checkpoint: embeddedReceipt?.payload });
    requireEvidence(canonical(atExport.result) === canonical(parseCanonical(members['verification.json'])), 'Export verification metadata mismatch');
    requireEvidence(verified.pdf.sha256 === descriptors['original.pdf'].sha256 &&
      verified.pdf.byte_length === descriptors['original.pdf'].length, 'Original PDF digest or length mismatch');
    return {
      ...verified.result,
      ...(verified.signed ? {
        associate_signature: 'VERIFIED_LOCAL_SIGNATURE', associate_id: verified.signed.manifest.associate_id,
        partner_id: verified.signed.manifest.partner_id, signed_at: verified.signed.authorized_at,
      } : {}),
      ...(verified.decisionEvent?.changes.final_report_sha256
        ? { final_report_sha256: verified.decisionEvent.changes.final_report_sha256,
            final_report_version: verified.decisionEvent.changes.final_report_version || '1.0' } : {}),
    };
  } finally {
    await file.close();
  }
}

module.exports = { createBundle, verifyBundle };
