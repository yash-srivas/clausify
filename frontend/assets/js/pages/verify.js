/**
 * Document Verification Page Controller
 */
document.addEventListener('DOMContentLoaded', async () => {
  const params = new URLSearchParams(window.location.search);
  const snapshotId = params.get('snapshot');
  const hash = params.get('hash');

  const dot = document.getElementById('statusDot');
  const title = document.getElementById('statusTitle');
  const subtitle = document.getElementById('statusSubtitle');
  const homeLink = document.getElementById('statusHomeLink');

  function setStatus(kind, heading, text, showHome = false) {
    if (dot) {
      dot.className = 'dot ' + (kind === 'ok' ? 'dot-ok' : kind === 'error' ? 'dot-down' : '');
    }
    if (title) title.textContent = heading;
    if (subtitle) subtitle.textContent = text;
    if (homeLink) homeLink.classList.toggle('hidden', !showHome);
  }

  if (!snapshotId) {
    setStatus('neutral', 'No verification record selected', 'Open this page from a valid verification link or QR code.', true);
    return;
  }

  try {
    const qs = hash ? `?hash=${encodeURIComponent(hash)}` : '';
    const res = await fetch(`/api/verify/${encodeURIComponent(snapshotId)}${qs}`);
    const data = await res.json();
    if (!res.ok) {
      setStatus('error', 'Verification record not found', data?.error?.message || 'No matching snapshot exists.', true);
      return;
    }

    if (data.verified) {
      setStatus('ok', 'Verified', 'Signature and document hash match the recorded snapshot.');
    } else {
      setStatus(
        'error',
        'Verification failed',
        data.hash_match === false ? 'The provided hash does not match the recorded snapshot.' : 'Signature or integrity check failed.',
        true
      );
    }

    document.getElementById('vContractTitle').textContent = data.contract_title || '--';
    document.getElementById('vOrgName').textContent = data.organization_name || 'Organization';
    document.getElementById('vRiskScore').textContent =
      data.overall_risk_score == null
        ? (data.status || 'Reviewed')
        : `Risk ${data.overall_risk_score}/100`;
    document.getElementById('vReportRef').textContent = data.report_ref ? data.report_ref : `rev ${data.review_revision || '--'}`;

    const a = data.associate_signature;
    document.getElementById('vAssocName').textContent = a?.name || 'Not recorded';
    document.getElementById('vAssocEmail').textContent = a?.email || '';
    document.getElementById('vAssocKey').textContent = a?.key_fingerprint ? `${a.key_fingerprint.slice(0, 16)}…` : '--';
    document.getElementById('vAssocTime').textContent = a?.signed_at ? new Date(a.signed_at).toLocaleString() : '--';

    const p = data.partner_decision;
    document.getElementById('vPartnerName').textContent = p?.partner_name || 'Pending partner decision';
    document.getElementById('vPartnerEmail').textContent = p?.partner_email || '';
    document.getElementById('vDecision').textContent = p?.decision ? p.decision.toUpperCase() : 'Awaiting decision';
    document.getElementById('vPartnerTime').textContent = p?.decided_at ? new Date(p.decided_at).toLocaleString() : '--';

    document.getElementById('vSnapshotId').textContent = snapshotId;
    document.getElementById('vPdfHash').textContent = data.pdf_sha256 || '--';
    document.getElementById('vSnapshotHash').textContent = data.snapshot_sha256 || '--';
    document.getElementById('vCheckpoint').textContent = data.checkpoint?.verified
      ? `Verified · ${new Date(data.checkpoint.timestamp).toLocaleString()}`
      : 'Pending or unavailable';

    if (data.contract_id) {
      document.getElementById('openContractLink').href = `/associate/review.html?id=${encodeURIComponent(data.contract_id)}`;
    }
    document.getElementById('certificateBody').hidden = false;
  } catch (err) {
    setStatus('error', 'Verification unavailable', err.message || 'Could not reach verification server.', true);
  }
});
