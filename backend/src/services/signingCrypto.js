const { createPublicKey, verify, createHmac, timingSafeEqual } = require('node:crypto');

function decode(value, expectedLength) {
  if (typeof value !== 'string' || value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === expectedLength && bytes.toString('base64url') === value ? bytes : null;
}

function publicKey(value) {
  const der = decode(value, 91);
  if (!der) throw new Error('Invalid signing public key');
  const key = createPublicKey({ key: der, type: 'spki', format: 'der' });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails.namedCurve !== 'prime256v1' ||
      !key.export({ format: 'der', type: 'spki' }).equals(der)) throw new Error('Invalid signing public key');
  return { key, der };
}

function verifySignature(key, bytes, signature) {
  const encoded = decode(signature, 64);
  return Boolean(encoded && verify('sha256', bytes, { key, dsaEncoding: 'ieee-p1363' }, encoded));
}

function digestOtp(pepper, challengeId, otp) {
  return createHmac('sha256', pepper).update(`clausify.email.otp.v1:${challengeId}:${otp}`).digest();
}

function checkOtp(pepper, challengeId, otp, expected) {
  return typeof otp === 'string' && /^\d{8}$/.test(otp) && Buffer.isBuffer(expected) &&
    expected.length === 32 && timingSafeEqual(digestOtp(pepper, challengeId, otp), expected);
}

module.exports = { publicKey, verifySignature, digestOtp, checkOtp };
