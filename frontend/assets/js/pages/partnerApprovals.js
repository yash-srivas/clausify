/**
 * Partner Approvals Queue Controller
 */
import { api } from '../api.js';
import { requireAuth, renderNavbar, getToken } from '../auth.js';
import { showToast } from '../toast.js';
import { signPartnerDecision } from '../reviewSigning.js';

let contracts = [];
let activeStatusFilter = 'escalated';
let activeContractForDecision = null;
let decisionTarget = null;
let decisionRole = null;
let decisionUserId = null;

document.addEventListener('DOMContentLoaded', async () => {
  const user = requireAuth(['partner', 'admin']);
  if (!user) return;
  decisionRole = user.role;
  decisionUserId = user.id;

  renderNavbar('partner-approvals');

  setupFilterTabs();
  setupDecisionButtons();

  document.getElementById('refreshQueueBtn').addEventListener('click', () => loadContracts());
  await loadContracts();
});

function setupFilterTabs() {
  const pills = document.querySelectorAll('.filter-pill');
  pills.forEach((pill) => {
    pill.addEventListener('click', () => {
      pills.forEach((p) => p.classList.remove('is-active', 'active'));
      pill.classList.add('is-active');
      activeStatusFilter = pill.getAttribute('data-status');
      renderTable();
    });
  });
}

async function loadContracts() {
  try {
    const res = await api.get('/contracts');
    contracts = Array.isArray(res) ? res : (res.contracts || []);
    const escalated = contracts.filter((c) => c.status === 'escalated');
    document.getElementById('escalatedCount').textContent = escalated.length;
    renderTable();
  } catch (err) {
    showToast('Failed to load approvals: ' + err.message, 'error');
  }
}

function renderTable() {
  const tbody = document.getElementById('approvalsTableBody');
  let filtered = contracts;
  if (activeStatusFilter !== 'all') {
    filtered = filtered.filter((c) => c.status === activeStatusFilter);
  }

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7"><div class="empty-state">No agreements in this queue.</div></td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map((c) => {
      const dotClass =
        c.overall_risk_score == null
          ? ''
          : c.overall_risk_score >= 67
          ? 'dot-high'
          : c.overall_risk_score >= 34
          ? 'dot-med'
          : 'dot-low';

      const statusHtml =
        c.status === 'escalated'
          ? '<span class="status-text"><span class="dot dot-warn"></span>Escalated</span>'
          : c.status === 'approved'
          ? '<span class="status-text"><span class="dot dot-ok"></span>Approved</span>'
          : c.status === 'rejected'
          ? '<span class="status-text"><span class="dot dot-down"></span>Rejected</span>'
          : `<span class="status-text"><span class="dot"></span>${escapeHtml(c.status)}</span>`;

      const dateStr = c.created_at
        ? new Date(c.created_at).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })
        : '—';

      return `
        <tr>
          <td>
            <div style="font-weight:500;">${escapeHtml(c.title || c.original_filename)}</div>
            <div class="text-xs text-muted">${escapeHtml(c.original_filename)}</div>
          </td>
          <td class="text-muted">${escapeHtml(c.template_name || 'Standard playbook')}</td>
          <td>${statusHtml}</td>
          <td class="table-num">
            ${c.overall_risk_score != null ? `<span class="status-text" style="justify-content:flex-end; font-variant-numeric:tabular-nums;">${c.overall_risk_score} <span class="dot ${dotClass}"></span></span>` : '<span class="text-muted">—</span>'}
          </td>
          <td class="text-muted">${escapeHtml(c.uploader_name || 'Associate')}</td>
          <td class="text-muted" style="white-space:nowrap;">${dateStr}</td>
          <td class="table-actions">
            <button type="button" class="link review-btn" data-id="${escapeHtml(c.id)}">${decisionRole === 'partner' && c.status === 'escalated' ? 'Review' : 'View'}</button>
          </td>
        </tr>
      `;
    })
    .join('');

  tbody.querySelectorAll('.review-btn').forEach((btn) => {
    btn.addEventListener('click', () => openDecisionModal(btn.getAttribute('data-id')));
  });
}

async function openDecisionModal(contractId) {
  const contract = contracts.find((c) => c.id === contractId);
  if (!contract) return;

  const selection = { id: contractId };
  activeContractForDecision = selection;
  setDecisionTarget(null);
  document.getElementById('modalSigningStatus').textContent = 'Checking...';
  const verifyBadge = document.getElementById('attrVerifyBadge');
  if (verifyBadge) verifyBadge.innerHTML = '<span class="dot"></span>Checking...';
  document.getElementById('partnerExportReportBtn').disabled = true;
  document.getElementById('partnerEvidenceBundleBtn').hidden = true;
  document.getElementById('partnerFinalReportStatus').textContent = '';
  document.getElementById('materialRiskPanel').hidden = true;
  document.getElementById('acknowledgeMaterialRisks').checked = false;
  document.getElementById('verifySubmissionAgainBtn').hidden = true;
  const attrCard = document.getElementById('associateAttributionCard');
  if (attrCard) attrCard.hidden = true;

  document.getElementById('modalContractTitle').textContent = contract.title || contract.original_filename;
  document.getElementById('modalRiskScore').textContent = contract.overall_risk_score == null ? '—' : `${contract.overall_risk_score}`;
  document.getElementById('openFullReviewBtn').href = `/associate/review.html?id=${encodeURIComponent(contract.id)}`;
  document.getElementById('partnerNoteInput').value = '';

  window.UI.modal.open('decisionModal');

  const accordion = document.getElementById('modalFindingsAccordion');
  document.getElementById('modalHighRiskCount').textContent = '—';
  document.getElementById('modalTotalFindings').textContent = '—';
  accordion.innerHTML = '<div class="text-muted text-sm" style="padding:8px 0;">Loading findings...</div>';

  try {
    const res = await api.get(`/contracts/${contractId}/findings`);
    if (activeContractForDecision !== selection) return;
    const { contract: displayed, findings } = res;
    if (displayed?.id !== contractId || typeof displayed.review_revision !== 'string' || !Array.isArray(findings)) {
      throw new Error('The current review could not be verified');
    }

    document.getElementById('modalContractTitle').textContent = displayed.title || displayed.original_filename;
    document.getElementById('modalRiskScore').textContent = displayed.overall_risk_score == null ? '—' : `${displayed.overall_risk_score}`;

    const highCount = findings.filter((f) => f.risk_level === 'HIGH').length;
    document.getElementById('modalHighRiskCount').textContent = highCount;
    const reviewItems = findings.filter((f) => f.analysis_evidence && f.risk_level == null).length;
    const satisfactory = findings.filter((f) => f.analysis_evidence?.status === 'SATISFACTORY_REVIEW').length;
    document.getElementById('modalTotalFindings').textContent = `${findings.length - reviewItems} scored${satisfactory ? ` · ${satisfactory} satisfactory` : ''}`;

    if (findings.length === 0) {
      accordion.innerHTML = '<div class="text-muted text-sm" style="padding:8px 0;">No findings recorded.</div>';
      await verifyDisplayedSubmission(displayed, selection);
      return;
    }

    accordion.innerHTML = findings
      .map((f, i) => {
        const dotClass = f.risk_level === 'HIGH' ? 'dot-high' : f.risk_level === 'MEDIUM' ? 'dot-med' : 'dot-low';
        const loc =
          f.page == null
            ? 'No source located'
            : `${f.analysis_evidence?.clause_number ? 'Clause ' + escapeHtml(f.analysis_evidence.clause_number) + ' · ' : ''}Page ${escapeHtml(f.page)}`;
        return `
          <div class="accordion-item">
            <button type="button" class="accordion-trigger" aria-expanded="false" aria-controls="dec-acc-${i}">
              <span style="display:flex; align-items:center; gap:8px;">
                <span class="dot ${dotClass}" aria-hidden="true"></span>
                <span>${escapeHtml(formatClauseTitle(f.clause_type))}</span>
              </span>
              <span class="text-xs text-muted">${loc}</span>
            </button>
            <div class="accordion-panel" id="dec-acc-${i}" hidden style="font-size:13px; display:flex; flex-direction:column; gap:6px;">
              <div><strong>Explanation:</strong> ${escapeHtml(f.reason || '')}</div>
              ${f.associate_replacement != null ? `<div><strong>Associate replacement:</strong> ${escapeHtml(f.associate_replacement)}</div>` : ''}
              <div><strong>Suggested rewrite:</strong> ${escapeHtml(f.suggested_rewrite || 'None')}</div>
            </div>
          </div>
        `;
      })
      .join('');

    window.UI.accordion.init(accordion);
    selection.findings = findings;
    await verifyDisplayedSubmission(displayed, selection);
  } catch (err) {
    if (activeContractForDecision !== selection) return;
    accordion.textContent = `Failed to load findings: ${err.message}`;
    document.getElementById('modalSigningStatus').textContent = 'Verification unavailable.';
  }
}

const decisionActions = [
  ['approveBtn', 'approve', 'Agreement approved.'],
  ['rejectBtn', 'reject', 'Agreement rejected.'],
  ['requestChangesBtn', 'request-changes', 'Revisions requested.'],
];

function setDecisionTarget(target) {
  decisionTarget = target;
  for (const [id] of decisionActions) document.getElementById(id).disabled = !target;
}

async function verifyDisplayedSubmission(contract, selection) {
  const label = document.getElementById('modalSigningStatus');
  const retry = document.getElementById('verifySubmissionAgainBtn');
  const verifyBadge = document.getElementById('attrVerifyBadge');
  selection.displayed = contract;
  retry.hidden = true;

  const snapshotId = contract.submission_snapshot?.id;
  if (!snapshotId) {
    label.textContent = 'Not verified — no signed submission available.';
    if (verifyBadge) verifyBadge.innerHTML = '<span class="dot dot-down"></span>Not verified';
    return;
  }

  try {
    const state = await api.get(`/contracts/${contract.id}/evidence/${snapshotId}/verify`);
    if (activeContractForDecision !== selection) return;
    const signer = state.signing;
    if (
      state.snapshot_id !== snapshotId ||
      state.stream_id !== contract.id ||
      !signer ||
      signer.snapshot_sha256 !== contract.submission_snapshot.sha256
    ) {
      label.textContent = 'Not verified — signature mismatch.';
      if (verifyBadge) verifyBadge.innerHTML = '<span class="dot dot-down"></span>Not verified';
      return;
    }

    const identity = `${signer.associate_name} · ${signer.signed_at}`;
    const attrCard = document.getElementById('associateAttributionCard');
    if (attrCard) {
      const findings = selection.findings || [];
      const editedCount = findings.filter((f) => f.associate_replacement != null).length;
      const acceptedCount = findings.filter((f) => f.status === 'accepted').length;
      const dismissedCount = findings.filter((f) => f.status === 'dismissed').length;
      const commentCount = findings.reduce((sum, f) => sum + (f.comments?.length || 0), 0);
      document.getElementById('attrAssociateName').textContent = signer.associate_name || 'Associate';
      document.getElementById('attrAssociateEmail').textContent = signer.associate_email ? `(${signer.associate_email})` : '';
      document.getElementById('attrChangesSummary').textContent = `${acceptedCount} accepted · ${dismissedCount} dismissed · ${editedCount} edited · ${commentCount} comments`;
      document.getElementById('attrKeyFingerprint').textContent = signer.credential_sha256 ? `${signer.credential_sha256.slice(0, 16)}…` : '--';
      document.getElementById('attrSignedAt').textContent = signer.signed_at || '--';
      const qrImg = document.getElementById('attrQrImage');
      const qrLink = document.getElementById('attrQrLink');
      if (qrImg && qrLink) {
        qrImg.src = `/api/verify/${encodeURIComponent(snapshotId)}/qr`;
        qrLink.href = `/verify.html?snapshot=${encodeURIComponent(snapshotId)}&hash=${encodeURIComponent(signer.snapshot_sha256)}`;
      }
      attrCard.hidden = false;
    }

    if (state.state !== 'VERIFIED_THROUGH_CHECKPOINT') {
      label.textContent = `${identity} · awaiting checkpoint verification.`;
      if (verifyBadge) verifyBadge.innerHTML = '<span class="dot dot-warn"></span>Not verified';
      retry.hidden = false;
      return;
    }

    if (verifyBadge) verifyBadge.innerHTML = '<span class="dot dot-ok"></span>Verified';
    label.textContent = `Verified · ${identity} · revision ${signer.review_revision}`;

    if (state.final_report_sha256 && ['approved', 'rejected'].includes(contract.status)) {
      selection.finalSnapshot = snapshotId;
      document.getElementById('partnerExportReportBtn').disabled = false;
      document.getElementById('partnerEvidenceBundleBtn').hidden = false;
      document.getElementById('partnerFinalReportStatus').textContent = `Final report v${state.final_report.version} · ${state.final_report.issued_at}`;
    }

    if (
      decisionRole === 'partner' &&
      contract.status === 'escalated' &&
      signer.status === 'VERIFIED_LOCAL_SIGNATURE' &&
      signer.review_revision === contract.review_revision
    ) {
      if (signer.partner_id === decisionUserId) {
        const material = state.material_findings || [];
        if (material.length) {
          document.getElementById('materialRiskPanel').hidden = false;
          document.getElementById('materialRiskSummary').textContent =
            'Material findings require acknowledgment and rationale for approval: ' +
            material.map((f) => `${formatClauseTitle(f.category)} (${f.severity})`).join(' · ');
        }
        setDecisionTarget({
          id: contract.id,
          review_revision: contract.review_revision,
          snapshot_id: snapshotId,
          material: material.length,
        });
      } else {
        label.textContent += ' · assigned to a different partner';
      }
    }
  } catch (error) {
    if (activeContractForDecision === selection) {
      label.textContent = `Not verified — ${error.message}`;
      if (verifyBadge) verifyBadge.innerHTML = '<span class="dot dot-down"></span>Not verified';
      retry.hidden = false;
    }
  }
}

function setupDecisionButtons() {
  setDecisionTarget(null);
  document.getElementById('verifySubmissionAgainBtn').addEventListener('click', () => {
    const selection = activeContractForDecision;
    if (selection?.displayed) openDecisionModal(selection.id);
  });

  for (const [buttonId, action, message] of decisionActions) {
    document.getElementById(buttonId).addEventListener('click', async () => {
      const target = decisionTarget;
      const selection = activeContractForDecision;
      if (!target) return;
      const note = document.getElementById('partnerNoteInput').value.trim();
      const acknowledge = action === 'approve' && target.material > 0;
      if (acknowledge && (!note || !document.getElementById('acknowledgeMaterialRisks').checked)) {
        showToast('Acknowledge material findings and enter a rationale.', 'info');
        return;
      }
      if (action !== 'approve' && !note) {
        showToast('Enter a decision note.', 'info');
        return;
      }
      if (action === 'reject') {
        const ok = await window.UI.confirm({
          title: 'Reject agreement',
          message: 'Rejecting this agreement will record a final partner decision.',
          confirmText: 'Reject',
          danger: true,
        });
        if (!ok) return;
      }

      setDecisionTarget(null);
      try {
        const decisionMap = { approve: 'approved', reject: 'rejected', 'request-changes': 'changes_requested' };
        const result = await signPartnerDecision({
          contractId: target.id,
          reviewRevision: target.review_revision,
          snapshotId: target.snapshot_id,
          action,
          decision: decisionMap[action],
          note,
          acknowledgeMaterialRisks: acknowledge,
        });
        if (!result) {
          if (activeContractForDecision === selection) setDecisionTarget(target);
          return;
        }
        showToast(message, 'success');
        if (activeContractForDecision === selection) window.UI.modal.close('decisionModal');
        await loadContracts();
      } catch (err) {
        if (activeContractForDecision !== selection) return;
        setDecisionTarget(target);
        showToast('Decision failed: ' + err.message, 'error');
      }
    });
  }

  const exportBtn = document.getElementById('partnerExportReportBtn');
  for (const [button, artifact, filename] of [
    [exportBtn, 'report', 'Clausify-Final-Review.pdf'],
    [document.getElementById('partnerEvidenceBundleBtn'), 'export', 'Clausify-Evidence.tar'],
  ]) {
    button.addEventListener('click', async () => {
      const selection = activeContractForDecision;
      if (!selection?.finalSnapshot) return;
      button.disabled = true;
      try {
        const token = getToken() || localStorage.getItem('token');
        const res = await fetch(`/api/contracts/${selection.id}/evidence/${selection.finalSnapshot}/${artifact}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new Error('Failed to generate report');
        const blob = await res.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.URL.revokeObjectURL(url);
        showToast(artifact === 'report' ? 'Final report downloaded.' : 'Evidence downloaded.', 'success');
      } catch (err) {
        showToast('Export failed: ' + err.message, 'error');
      } finally {
        if (activeContractForDecision === selection) button.disabled = false;
      }
    });
  }
}

function formatClauseTitle(type) {
  if (!type) return 'General Clause';
  return type
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
