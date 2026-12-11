function shortHash(hex, len = 16) {
  return typeof hex === 'string' && hex.length >= len ? `${hex.slice(0, len)}...` : (hex || 'N/A');
}

function shortText(str, max = 48) {
  const s = String(str || 'Contract Review').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

function buildQrCertificateText({
  snapshotId,
  snapshotSha256,
  pdfSha256,
  reportRef,
  contractTitle,
  overallRiskScore,
  status,
  reviewRevision,
  associateName,
  associateEmail,
  associateFingerprint,
  partnerName,
  partnerDecision,
  partnerSigned,
  baseUrl,
}) {
  const lines = [
    'CLAUSIFY VERIFICATION CERTIFICATE',
    `Contract: ${shortText(contractTitle)}`,
    `Ref: ${reportRef || snapshotId.slice(0, 8)} | Rev: ${reviewRevision ?? '-'}`,
    `Risk: ${overallRiskScore == null ? 'N/A' : `${overallRiskScore}/100`} | Status: ${String(status || 'VERIFIED').toUpperCase()}`,
    `Associate: ${shortText(associateName || 'Unknown', 32)}${associateEmail ? ` (${associateEmail})` : ''}`,
    `Assoc Key: ${shortHash(associateFingerprint)}`,
    partnerDecision
      ? `Partner: ${shortText(partnerName || 'Partner', 32)} | ${String(partnerDecision).toUpperCase()}${partnerSigned ? ' (ECDSA Signed)' : ''}`
      : `Partner: ${shortText(partnerName || 'Pending', 32)}`,
    `PDF SHA256: ${shortHash(pdfSha256)}`,
    `Snap SHA256: ${shortHash(snapshotSha256)}`,
  ];
  if (baseUrl) {
    const clean = baseUrl.replace(/\/$/, '');
    lines.push(`Verify: ${clean}/verify.html?snapshot=${snapshotId}&hash=${snapshotSha256}`);
  }
  return lines.join('\n');
}

module.exports = { buildQrCertificateText };
