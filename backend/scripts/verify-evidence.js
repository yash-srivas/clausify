const { createPublicKey } = require('node:crypto');
const { verifyBundle } = require('../src/services/evidenceBundle');
const { readSmall } = require('../src/services/checkpointStore');
const { UUID, parseCanonical, requireEvidence } = require('../src/services/evidenceFormat');

async function main() {
  const [archive, publicFile, receiptFile, storeId] = process.argv.slice(2);
  if (!archive || !publicFile || !receiptFile || !UUID.test(storeId)) {
    console.error('Usage: node backend/scripts/verify-evidence.js <archive.tar> <trusted-public.pem> <trusted-receipt.json> <trusted-store-uuid>');
    process.exitCode = 1;
    return;
  }
  const key = createPublicKey(await readSmall(publicFile));
  requireEvidence(key.asymmetricKeyType === 'ed25519', 'Invalid checkpoint key');
  const result = await verifyBundle(archive, parseCanonical(await readSmall(receiptFile)), key, storeId);
  console.log(JSON.stringify(result));
  if (result.state !== 'VERIFIED_THROUGH_CHECKPOINT') process.exitCode = 2;
}

main().catch(error => {
  console.error(error.state || 'UNAVAILABLE', error.state ? error.message : 'Unable to open the verification inputs');
  process.exitCode = 1;
});
