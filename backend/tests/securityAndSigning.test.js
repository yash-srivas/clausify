const { webcrypto, createHash, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const config = require('../src/config/env');
const { verifyContractAccess } = require('../src/services/contractAccess');
const { encryptBuffer, decryptBuffer, isEncryptedBuffer, encryptFileInPlace } = require('../src/utils/fileEncryption');
const { withVerifiedContractPdf } = require('../src/utils/verifiedContractPdf');
const { publicKey, verifySignature } = require('../src/services/signingCrypto');
const { canonical } = require('../src/services/evidenceFormat');

describe('Security Properties: Partner Isolation, PDF Encryption at Rest & Partner Signing', () => {
  const orgId = randomUUID();
  const assocId = randomUUID();
  const partnerA = randomUUID();
  const partnerB = randomUUID();

  test('verifyContractAccess restricts assigned contracts to only the assigned Partner', () => {
    const contract = {
      id: randomUUID(),
      organization_id: orgId,
      uploaded_by: assocId,
      assigned_partner_id: partnerA,
    };

    expect(() => verifyContractAccess(contract, { id: assocId, role: 'associate', organization_id: orgId })).not.toThrow();
    expect(() => verifyContractAccess(contract, { id: partnerA, role: 'partner', organization_id: orgId })).not.toThrow();

    expect(() => verifyContractAccess(contract, { id: partnerB, role: 'partner', organization_id: orgId }))
      .toThrow(expect.objectContaining({ status: 403, code: 'FORBIDDEN' }));

    expect(() => verifyContractAccess(contract, { id: partnerA, role: 'partner', organization_id: randomUUID() }))
      .toThrow(expect.objectContaining({ status: 404, code: 'CONTRACT_NOT_FOUND' }));
  });

  test('AES-256-GCM encrypts PDFs at rest, decrypts in verifiedContractPdf, and detects tampering', async () => {
    const prevKey = process.env.FILE_ENCRYPTION_KEY;
    process.env.FILE_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    await fs.mkdir(config.uploadDir, { recursive: true });
    const filename = `enc-test-${randomUUID()}.pdf`;
    const filePath = path.join(config.uploadDir, filename);
    const plaintext = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
    const expectedHash = createHash('sha256').update(plaintext).digest('hex');

    try {
      await fs.writeFile(filePath, plaintext);
      await encryptFileInPlace(filePath);
      const onDisk = await fs.readFile(filePath);
      expect(isEncryptedBuffer(onDisk)).toBe(true);
      expect(onDisk.includes(Buffer.from('%PDF-1.4'))).toBe(false);
      expect(decryptBuffer(onDisk).equals(plaintext)).toBe(true);

      let readBytes;
      await withVerifiedContractPdf(filePath, expectedHash, async (stream, size) => {
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        readBytes = Buffer.concat(chunks);
        expect(size).toBe(BigInt(plaintext.length));
      }, BigInt(plaintext.length));
      expect(readBytes.equals(plaintext)).toBe(true);

      // Tamper 1 byte in ciphertext
      const tampered = Buffer.from(onDisk);
      tampered[25] ^= 0xff;
      await fs.writeFile(filePath, tampered);
      await expect(withVerifiedContractPdf(filePath, expectedHash, async () => {}, BigInt(plaintext.length)))
        .rejects.toMatchObject({ status: 409, code: 'CONTRACT_FILE_INTEGRITY_ERROR' });
    } finally {
      process.env.FILE_ENCRYPTION_KEY = prevKey;
      await fs.unlink(filePath).catch(() => {});
    }
  });

  test('Partner ECDSA P-256 decision signature verifies canonical manifest and rejects tampering', async () => {
    const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const spki = Buffer.from(await webcrypto.subtle.exportKey('spki', pair.publicKey)).toString('base64url');
    const manifest = {
      format: 'clausify.partner.decision.v1',
      algorithm: 'ES256',
      contract_id: randomUUID(),
      organization_id: orgId,
      partner_id: partnerA,
      snapshot_id: randomUUID(),
      decision: 'approved',
      note_sha256: createHash('sha256').update('Approved after review').digest('hex'),
      review_revision: '5',
    };
    const manifestBytes = Buffer.from(canonical(manifest));
    const sig = Buffer.from(
      await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, manifestBytes)
    ).toString('base64url');

    const { key } = publicKey(spki);
    expect(verifySignature(key, manifestBytes, sig)).toBe(true);

    const tamperedBytes = Buffer.from(canonical({ ...manifest, decision: 'rejected' }));
    expect(verifySignature(key, tamperedBytes, sig)).toBe(false);
  });
});
