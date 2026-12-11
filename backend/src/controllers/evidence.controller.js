const { pipeline } = require('node:stream/promises');
const db = require('../config/db');
const { verifyContractAccess } = require('../services/contractAccess');
const { createBundle } = require('../services/evidenceBundle');
const { EvidenceError } = require('../services/evidenceFormat');
const { withVerifiedContractPdf } = require('../utils/verifiedContractPdf');
const { readVerification, snapshotNotFound, verifyPdf, fileFailure } = require('../services/submissionVerification');
const { loadFinalReport, finalReportMetadata } = require('../services/finalReviewReport');
const { materialFindings } = require('../services/finalReviewPolicy');

function handleEvidence(mode) {
  return async (req, res) => {
    const { id, snapshotId } = req.params;
    const contractId = id.toLowerCase();
    const frozenId = snapshotId.toLowerCase();
    try {
      const { rows: [contract] } = await db.query(
        `SELECT c.id, c.uploaded_by, c.organization_id,
                (SELECT s.partner_id FROM public.submission_signatures s
                 WHERE s.contract_id = c.id AND s.snapshot_id = $2 LIMIT 1) AS assigned_partner_id
         FROM contracts c WHERE c.id = $1`,
        [contractId, frozenId]
      );
      verifyContractAccess(contract, req.user);
      const { input, verified, receipt } = await readVerification(db, contract, frozenId, req.user.id,
        { requireCheckpoint: mode === 'report' });
      const { artifact, sha256, byte_length: length } = verified.pdf;
      if (mode === 'original') {
        return await withVerifiedContractPdf(artifact.filename, sha256, async stream => {
          res.set({ 'Content-Type': 'application/pdf', 'X-Artifact-SHA256': sha256, 'X-Content-Type-Options': 'nosniff' });
          await pipeline(stream, res);
        }, BigInt(length)).catch(error => { throw fileFailure(error); });
      }
      if (mode === 'archive') {
        return await withVerifiedContractPdf(artifact.filename, sha256, async stream => {
          const archive = createBundle(input, verified, receipt?.envelope ?? null, stream);
          res.set('Content-Type', 'application/x-tar');
          res.set('Content-Disposition', `attachment; filename="clausify-evidence-${frozenId}.tar"`);
          res.set('X-Content-Type-Options', 'nosniff');
          await pipeline(archive, res);
        }, BigInt(length)).catch(error => { throw fileFailure(error); });
      }
      await verifyPdf(verified);
      if (mode === 'report') {
        if (!verified.signed) {
          return res.status(404).json({ error: { code: 'FINAL_REPORT_NOT_FOUND', message: 'This historical decision predates signed final reports' } });
        }
        const report = await loadFinalReport(db, frozenId, input.decision, verified.decisionEvent);
        res.set({
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="clausify-final-review-${frozenId}.pdf"`,
          'X-Content-Type-Options': 'nosniff',
          'X-Artifact-SHA256': report.pdf_sha256,
          'X-Report-Version': finalReportMetadata(verified.decisionEvent).version,
        });
        return res.send(report.pdf_bytes);
      }
      return res.json({
        ...verified.result,
        ...(verified.signingStatus ? { signing: verified.signingStatus } : {}),
        ...(verified.decisionEvent?.changes.final_report_sha256
          ? { final_report_sha256: verified.decisionEvent.changes.final_report_sha256,
              final_report: finalReportMetadata(verified.decisionEvent) } : {}),
        ...(input.decision ? {} : { material_findings: materialFindings(verified.snapshot.findings) }),
      });
    } catch (error) {
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      if (error.code === 'P0002' || error.code === '42501') error = snapshotNotFound();
      if (['P1D02', '22021', '22P02'].includes(error.code)) error = new EvidenceError('Submission evidence scope or linkage mismatch');
      if (error.status === 403 || error.status === 404 || error.code === 'CHECKPOINT_PENDING') {
        return res.status(error.status).json({ error: { code: error.code, message: error.message } });
      }
      if (error.state === 'MISMATCH') return res.status(409).json({ state: 'MISMATCH', message: error.message });
      return res.status(503).json({ state: 'UNAVAILABLE', message: 'Evidence verification could not be completed' });
    }
  };
}

module.exports = {
  verifySubmission: handleEvidence('verify'), exportSubmission: handleEvidence('archive'), finalReport: handleEvidence('report'),
  originalSubmissionPdf: handleEvidence('original'),
};
