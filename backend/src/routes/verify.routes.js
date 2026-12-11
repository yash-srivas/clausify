const express = require('express');
const { param } = require('express-validator');
const QRCode = require('qrcode');
const db = require('../config/db');
const validate = require('../middleware/validate');
const { sha256, parseCanonical } = require('../services/evidenceFormat');
const { loadCheckpointStore } = require('../services/checkpointStore');
const { buildQrCertificateText } = require('../services/qrCertificate');

const router = express.Router();

function buildVerifyUrl(req, snapshotId, snapshotHash) {
  const configured = process.env.APP_BASE_URL;
  const origin = configured || `${req.protocol}://${req.get('host')}`;
  return `${origin.replace(/\/$/, '')}/verify.html?snapshot=${encodeURIComponent(snapshotId)}&hash=${encodeURIComponent(snapshotHash)}`;
}

async function loadVerificationSummary(snapshotId) {
  const { rows: [row] } = await db.query(
    `SELECT s.id AS snapshot_id, s.contract_id, s.pending_review_revision::text AS review_revision,
            s.canonical_bytes AS snapshot_bytes, encode(s.snapshot_hash, 'hex') AS snapshot_sha256,
            s.created_at AS frozen_at,
            c.title AS contract_title, c.original_filename, c.status, c.overall_risk_score, c.file_hash,
            o.name AS organization_name,
            sig.credential_fingerprint AS associate_fingerprint, sig.proof_sha256 AS associate_proof_sha256,
            s.created_at AS associate_signed_at,
            assoc.name AS associate_name, assoc.email AS associate_email,
            a.id AS approval_id, a.decision, a.decided_at,
            partner.name AS partner_name, partner.email AS partner_email
     FROM public.evidence_snapshots s
     JOIN public.contracts c ON c.id = s.contract_id
     LEFT JOIN public.organizations o ON o.id = c.organization_id
     LEFT JOIN public.submission_signatures sig ON sig.snapshot_id = s.id AND sig.contract_id = s.contract_id
     LEFT JOIN public.users assoc ON assoc.id = sig.signer_id
     LEFT JOIN public.approvals a ON a.evidence_snapshot_id = s.id AND a.contract_id = s.contract_id
     LEFT JOIN public.users partner ON partner.id = a.decided_by
     WHERE s.id = $1
     ORDER BY a.decided_at DESC NULLS LAST LIMIT 1`,
    [snapshotId]
  );
  if (!row) return null;

  const actualHash = sha256(row.snapshot_bytes);
  const snapshotIntegrity = actualHash === row.snapshot_sha256;
  let snapshotPayload = null;
  try {
    snapshotPayload = parseCanonical(row.snapshot_bytes);
  } catch {
    snapshotPayload = null;
  }

  const { rows: decisionEventRows } = await db.query(
    `SELECT canonical_bytes, encode(event_hash, 'hex') AS event_hash, sequence::text AS sequence
     FROM public.evidence_events
     WHERE contract_id = $1 AND action = 'partner_decision'
     ORDER BY sequence DESC`,
    [row.contract_id]
  );

  let partnerEvent = null;
  for (const decisionEventRow of decisionEventRows) {
    try {
      const parsed = parseCanonical(decisionEventRow.canonical_bytes);
      if (parsed?.affected?.snapshot_id === snapshotId) {
        partnerEvent = parsed;
        break;
      }
    } catch {
      // ignore malformed historical row
    }
  }

  let checkpoint = null;
  try {
    const store = await loadCheckpointStore();
    const receipt = await store.readLatest(row.contract_id);
    if (receipt?.payload) {
      checkpoint = {
        verified: true,
        sequence: receipt.payload.sequence,
        chain_head: receipt.payload.chain_head,
        timestamp: receipt.payload.timestamp,
      };
    }
  } catch {
    checkpoint = { verified: false };
  }

  const changes = partnerEvent?.changes || {};
  return {
    snapshot_id: row.snapshot_id,
    contract_id: row.contract_id,
    report_ref: row.approval_id ? `CLR-${row.approval_id}` : null,
    contract_title: row.contract_title || row.original_filename || 'Contract Review',
    organization_name: row.organization_name || null,
    status: row.status,
    overall_risk_score: row.overall_risk_score,
    review_revision: row.review_revision,
    snapshot_sha256: row.snapshot_sha256,
    pdf_sha256: snapshotPayload?.original_pdf?.sha256 || row.file_hash || null,
    snapshot_integrity: snapshotIntegrity,
    associate_signature: row.associate_fingerprint ? {
      name: row.associate_name,
      email: row.associate_email,
      key_fingerprint: row.associate_fingerprint,
      proof_sha256: row.associate_proof_sha256,
      signed_at: row.associate_signed_at,
      algorithm: 'ECDSA P-256 (ES256)',
    } : null,
    partner_decision: row.decision ? {
      decision: row.decision,
      decided_at: row.decided_at,
      partner_name: row.partner_name,
      partner_email: row.partner_email,
      key_fingerprint: changes.partner_credential_fingerprint || null,
      proof_sha256: changes.partner_signing_proof_sha256 || null,
      final_report_sha256: changes.final_report_sha256 || null,
      final_report_version: changes.final_report_version || null,
      cryptographically_signed: Boolean(changes.partner_signing_proof_sha256),
    } : null,
    checkpoint,
  };
}

router.get('/:snapshotId', [param('snapshotId').isUUID()], validate, async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    const summary = await loadVerificationSummary(req.params.snapshotId.toLowerCase());
    if (!summary) {
      return res.status(404).json({ error: { code: 'SNAPSHOT_NOT_FOUND', message: 'Verification record not found' } });
    }
    const providedHash = typeof req.query.hash === 'string' ? req.query.hash.trim().toLowerCase() : null;
    const hashMatch = providedHash ? providedHash === summary.snapshot_sha256.toLowerCase() : true;
    const verified = Boolean(summary.snapshot_integrity && hashMatch && summary.associate_signature);
    return res.json({ verified, hash_match: hashMatch, ...summary });
  } catch (err) {
    next(err);
  }
});

router.get('/:snapshotId/qr', [param('snapshotId').isUUID()], validate, async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    const summary = await loadVerificationSummary(req.params.snapshotId.toLowerCase());
    if (!summary) {
      return res.status(404).json({ error: { code: 'SNAPSHOT_NOT_FOUND', message: 'Verification record not found' } });
    }
    const baseUrl = process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`;
    const qrPayload = buildQrCertificateText({
      snapshotId: summary.snapshot_id,
      snapshotSha256: summary.snapshot_sha256,
      pdfSha256: summary.pdf_sha256,
      reportRef: summary.report_ref,
      contractTitle: summary.contract_title,
      overallRiskScore: summary.overall_risk_score,
      status: summary.status,
      reviewRevision: summary.review_revision,
      associateName: summary.associate_signature?.name,
      associateEmail: summary.associate_signature?.email,
      associateFingerprint: summary.associate_signature?.key_fingerprint,
      partnerName: summary.partner_decision?.partner_name,
      partnerDecision: summary.partner_decision?.decision,
      partnerSigned: summary.partner_decision?.cryptographically_signed,
      baseUrl,
    });
    const png = await QRCode.toBuffer(qrPayload, {
      width: 260,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#10243B', light: '#FFFFFF' },
    });
    res.set('Content-Type', 'image/png');
    return res.send(png);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
