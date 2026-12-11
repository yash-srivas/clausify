const { publicKey, verifySignature } = require('./signingCrypto');

const MANIFEST = 'clausify.associate.signing.v1';
const PROOF = 'clausify.associate.proof.v1';
const CONSENT = 'clausify.review.submit.v1';

function verifyAssociateProof(bytes, binding, format) {
  const { SHA, parseCanonical, requireEvidence, sha256 } = format;
  requireEvidence(Buffer.isBuffer(bytes) && bytes.length <= 16384 && SHA.test(binding.proofHash) &&
    sha256(bytes) === binding.proofHash, 'Associate signature evidence digest mismatch');
  const proof = parseCanonical(bytes);
  const verifier = proofVerifiers.get(proof?.format);
  requireEvidence(verifier, 'This Associate signature proof format is unsupported');
  return verifier(proof, binding, format);
}

function verifyLocalProof(proof, binding, format) {
  const { UUID, SHA, canonical, requireEvidence, sha256 } = format;
  const m = proof?.manifest;
  requireEvidence(m?.format === MANIFEST && m.algorithm === 'ES256' &&
    m.consent === CONSENT && m.contract_id === binding.contractId && m.organization_id === binding.organizationId &&
    typeof m.organization_name === 'string' && m.organization_name.length > 0 && m.organization_name.length <= 255 &&
    UUID.test(m.organization_id) && m.associate_id === binding.associateId && m.associate_role === 'associate' &&
    UUID.test(m.partner_id) && UUID.test(m.challenge_id) && m.partner_id !== m.associate_id &&
    m.draft_revision === binding.draftRevision && m.pending_revision === binding.pendingRevision &&
    m.snapshot_sha256 === binding.snapshotHash && m.pdf_sha256 === binding.pdfHash && SHA.test(m.credential_sha256),
  'Signed Associate manifest does not identify the verified submission');
  const enrolled = Date.parse(proof.enrolled_at);
  const signed = Date.parse(binding.signedAt);
  const authorized = Date.parse(proof.authorized_at);
  const issued = Date.parse(m.issued_at);
  const expiry = Date.parse(m.expires_at);
  requireEvidence(enrolled <= issued && issued <= authorized && authorized <= expiry && authorized <= signed && expiry - issued === 600000,
    'Associate signing authorization timestamps are invalid');
  let key;
  try { key = publicKey(proof.public_key); } catch {
    requireEvidence(false, 'Associate signing public key is invalid');
  }
  requireEvidence(sha256(key.der) === m.credential_sha256 &&
    verifySignature(key.key, Buffer.from(canonical(m)), proof.signature), 'Associate signature is invalid');
  return proof;
}

const proofVerifiers = new Map([[PROOF, verifyLocalProof]]);

module.exports = { MANIFEST, PROOF, CONSENT, verifyAssociateProof };
