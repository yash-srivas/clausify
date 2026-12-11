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
      pills.forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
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
    showToast('Failed to load contracts: ' + err.message, 'danger');
  }
}

function renderTable() {
  const tbody = document.getElementById('approvalsTableBody');

  let filtered = contracts;
  if (activeStatusFilter !== 'all') {
    filtered = filtered.filter((c) => c.status === activeStatusFilter);
  }

  if (filtered.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="7" class="text-center py-4 text-muted">
          <i class="bi bi-inbox fs-4 d-block mb-1"></i>
          No contracts found in '${activeStatusFilter}' queue.
        </td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = filtered
    .map((c) => {
      let riskClass = 'badge-risk-low';
      let band = c.overall_risk_score == null ? 'NOT SCORED' : 'LOW RISK';
      if (c.overall_risk_score >= 67) {
        riskClass = 'badge-risk-high';
        band = 'HIGH RISK';
      } else if (c.overall_risk_score >= 34) {
        riskClass = 'badge-risk-medium';
        band = 'MEDIUM RISK';
      }

      const statusBadge =
        c.status === 'escalated'
          ? '<span class="clay-badge clay-badge-escalated"><i class="bi bi-exclamation-octagon"></i> ESCALATED</span>'
          : c.status === 'approved'
          ? '<span class="clay-badge clay-badge-approved"><i class="bi bi-check-circle-fill"></i> APPROVED</span>'
          : c.status === 'rejected'
          ? '<span class="clay-badge clay-badge-rejected"><i class="bi bi-x-circle-fill"></i> REJECTED</span>'
          : `<span class="clay-badge bg-secondary-subtle">${c.status}</span>`;

      return `
        <tr>
          <td>
            <div class="fw-bold text-dark fs-6 mb-1">${escapeHtml(c.title || c.original_filename)}</div>
            <div class="text-muted small text-truncate d-flex align-items-center gap-1" style="max-width: 260px;">
              <i class="bi bi-file-earmark-pdf text-danger"></i>
              <span>${escapeHtml(c.original_filename)}</span>
            </div>
          </td>
          <td>
            <span class="badge bg-white text-secondary border px-2 py-1 fw-semibold">
              <i class="bi bi-bookmark-check text-primary me-1"></i>${escapeHtml(c.template_name || 'Standard Safe Template')}
            </span>
          </td>
          <td>${statusBadge}</td>
          <td>
            <div class="d-flex align-items-center gap-2">
              <span class="badge ${riskClass} px-3 py-1 fs-6">${c.overall_risk_score !== null ? c.overall_risk_score : '--'}</span>
              <span class="small fw-bold text-muted">${band}</span>
            </div>
          </td>
          <td>
            <div class="d-flex align-items-center gap-2">
              <div class="rounded-circle bg-light border text-primary fw-bold d-flex align-items-center justify-content-center" style="width: 28px; height: 28px; font-size: 0.75rem;">
                ${escapeHtml((c.uploader_name || 'A').charAt(0).toUpperCase())}
              </div>
              <span class="small fw-medium text-dark">${escapeHtml(c.uploader_name || 'Associate')}</span>
            </div>
          </td>
          <td class="small text-muted fw-medium">${c.created_at ? new Date(c.created_at).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '--'}</td>
          <td class="text-end">
            <button class="btn btn-primary btn-sm px-3 py-1 shadow-sm review-btn" data-id="${c.id}">
              <i class="bi bi-gavel me-1"></i>${decisionRole === 'partner' && c.status === 'escalated' ? 'Decide' : 'View'}
            </button>
          </td>
        </tr>
      `;
    })
    .join('');

  tbody.querySelectorAll('.review-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-id');
      openDecisionModal(id);
    });
  });
}

async function openDecisionModal(contractId) {
  const contract = contracts.find((c) => c.id === contractId);
  if (!contract) return;

  const selection = { id: contractId };
  activeContractForDecision = selection;
  setDecisionTarget(null);
  document.getElementById('modalSigningStatus').textContent = 'Checking submission evidence…';
  document.getElementById('partnerExportReportBtn').disabled = true;
  document.getElementById('partnerEvidenceBundleBtn').hidden = true;
  document.getElementById('partnerFinalReportStatus').textContent = '';
  document.getElementById('materialRiskPanel').hidden = true;
  document.getElementById('acknowledgeMaterialRisks').checked = false;
  document.getElementById('verifySubmissionAgainBtn').hidden = true;
  const attrCard = document.getElementById('associateAttributionCard');
  if (attrCard) attrCard.hidden = true;

  document.getElementById('modalContractTitle').textContent = contract.title || contract.original_filename;
  document.getElementById('modalRiskScore').textContent = contract.overall_risk_score == null ? 'Not scored' : `${contract.overall_risk_score}/100`;
  document.getElementById('openFullReviewBtn').href = `/associate/review.html?id=${contract.id}`;
  document.getElementById('partnerNoteInput').value = '';

  const modalEl = document.getElementById('decisionModal');
  const modal = window.bootstrap.Modal.getOrCreateInstance(modalEl);
  modal.show();

  const accordion = document.getElementById('modalFindingsAccordion');
  document.getElementById('modalHighRiskCount').textContent = '—';
  document.getElementById('modalTotalFindings').textContent = '—';
  accordion.innerHTML = '<div class="text-center py-3 text-muted"><div class="spinner-border spinner-border-sm me-2"></div>Loading findings summary...</div>';

  try {
    const res = await api.get(`/contracts/${contractId}/findings`);
    if (activeContractForDecision !== selection) return;
    const { contract: displayed, findings } = res;
    if (displayed?.id !== contractId || typeof displayed.review_revision !== 'string' || !Array.isArray(findings)) {
      throw new Error('The current review could not be verified');
    }
    document.getElementById('modalContractTitle').textContent = displayed.title || displayed.original_filename;
    document.getElementById('modalRiskScore').textContent = displayed.overall_risk_score == null
      ? (displayed.analysis_context?.score_state === 'no_supported_risks' ? 'No scored risks' : 'Not scored') : `${displayed.overall_risk_score}/100`;

    const highCount = findings.filter((f) => f.risk_level === 'HIGH').length;
    document.getElementById('modalHighRiskCount').textContent = highCount;
    const reviewItems = findings.filter(f => f.analysis_evidence && f.risk_level == null).length;
    const satisfactory = findings.filter(f => f.analysis_evidence?.status === 'SATISFACTORY_REVIEW').length;
    document.getElementById('modalTotalFindings').textContent = `${findings.length - reviewItems} scored${satisfactory ? ` · ${satisfactory} satisfactory` : ''}${reviewItems > satisfactory ? ` · ${reviewItems - satisfactory} other unscored` : ''}`;

    if (findings.length === 0) {
      accordion.innerHTML = '<div class="text-muted small p-2">No risk findings recorded.</div>';
      await verifyDisplayedSubmission(displayed, selection);
      return;
    }

    accordion.innerHTML = findings
      .map((f, i) => {
        const riskClass = f.risk_level === 'HIGH' ? 'badge-risk-high' : f.risk_level === 'MEDIUM' ? 'badge-risk-medium' : 'badge-risk-low';
        return `
          <div class="accordion-item mb-1 border rounded">
            <h2 class="accordion-header" id="heading-${i}">
              <button class="accordion-button collapsed py-2 px-3 small" type="button" data-bs-toggle="collapse" data-bs-target="#collapse-${i}">
                <span class="badge ${f.risk_level ? riskClass : 'bg-light text-secondary'} me-2">${escapeHtml(f.risk_level || formatClauseTitle(f.analysis_evidence?.status?.toLowerCase()) || 'Not scored')}</span>
                <strong class="me-2">${escapeHtml(formatClauseTitle(f.clause_type))}</strong>
                <span class="text-muted small ms-auto me-2">${f.page == null ? 'No source located' : `${f.analysis_evidence?.clause_number ? 'Clause ' + escapeHtml(f.analysis_evidence.clause_number) + ' · ' : ''}${f.analysis_evidence?.source_segments?.length > 1 ? 'Pages ' + escapeHtml(f.analysis_evidence.source_segments[0].page) + '–' + escapeHtml(f.analysis_evidence.source_segments.at(-1).page) : 'Page ' + escapeHtml(f.page)}`}</span>
              </button>
            </h2>
            <div id="collapse-${i}" class="accordion-collapse collapse" data-bs-parent="#modalFindingsAccordion">
              <div class="accordion-body p-3 bg-light-subtle small">
                ${f.analysis_evidence?.source_segments ? f.analysis_evidence.source_segments.map(segment =>
                  `<div class="mb-2"><strong>Source excerpt · Page ${escapeHtml(segment.page)}:</strong> <span class="fst-italic text-muted" style="white-space: pre-wrap">${escapeHtml(segment.text)}</span></div>`).join('') :
                  `<div class="mb-2"><strong>Source excerpt:</strong> <span class="fst-italic text-muted">${escapeHtml(f.text_span || 'No supporting excerpt recorded.')}</span></div>`}
                <div class="mb-2"><strong>Review explanation:</strong> ${escapeHtml(f.reason)}</div>
                ${f.analysis_evidence ? `<div class="mb-2"><strong>Provenance:</strong> ${escapeHtml(f.analysis_evidence.provider)} · ${escapeHtml(formatClauseTitle(f.analysis_evidence.method))} · ${escapeHtml(formatClauseTitle(f.analysis_evidence.confidence))}</div>` : ''}
                ${f.associate_replacement != null ? `<div class="mb-2"><strong>Associate-edited replacement:</strong>
                  <div class="text-primary" style="white-space: pre-wrap; overflow-wrap: anywhere;">${escapeHtml(f.associate_replacement)}</div>
                  ${f.associate_editor_name ? `<small class="text-muted">Edited by ${escapeHtml(f.associate_editor_name)}</small>` : ''}
                </div>` : ''}
                <div><strong>AI suggestion:</strong> <span class="text-primary" style="white-space: pre-wrap; overflow-wrap: anywhere;">${escapeHtml(f.suggested_rewrite || 'No correction recorded.')}</span></div>
                ${f.original_suggested_rewrite != null && f.original_suggested_rewrite !== f.suggested_rewrite
                  ? `<div><strong>Original AI suggestion:</strong> <span style="white-space: pre-wrap; overflow-wrap: anywhere;">${escapeHtml(f.original_suggested_rewrite)}</span></div>` : ''}
                ${f.analysis_evidence?.status === 'SATISFACTORY_REVIEW' ? '' : `<div><strong>Associate disposition:</strong> ${escapeHtml(f.status)}</div>`}
                ${(f.comments || []).map(comment => `<p class="mt-2 mb-0"><strong>${escapeHtml(comment.user_name || 'Reviewer')}:</strong> ${escapeHtml(comment.body)}</p>`).join('')}
              </div>
            </div>
          </div>
        `;
      })
      .join('');
    selection.findings = findings;
    await verifyDisplayedSubmission(displayed, selection);
  } catch (err) {
    if (activeContractForDecision !== selection) return;
    accordion.textContent = `Failed to load findings: ${err.message}`;
    document.getElementById('modalSigningStatus').textContent = 'Submission verification unavailable.';
  }
}

const decisionActions = [
  ['approveBtn', 'approve', 'Contract approved successfully!'],
  ['rejectBtn', 'reject', 'Contract rejected.'],
  ['requestChangesBtn', 'request-changes', 'Changes requested. Contract returned to associate in review.'],
];

function setDecisionTarget(target) {
  decisionTarget = target;
  for (const [id] of decisionActions) document.getElementById(id).disabled = !target;
}

async function verifyDisplayedSubmission(contract, selection) {
  const label = document.getElementById('modalSigningStatus');
  const retry = document.getElementById('verifySubmissionAgainBtn');
  selection.displayed = contract;
  retry.hidden = true;
  const snapshotId = contract.submission_snapshot?.id;
  if (!snapshotId) {
    label.textContent = 'No signed frozen submission is available.';
    if (contract.status === 'escalated') {
      document.getElementById('modalFindingsAccordion').innerHTML +=
        '<p class="small text-muted mt-2">This review has no frozen submission. It must be reopened and resubmitted before a decision.</p>';
    }
    return;
  }
  try {
    const state = await api.get(`/contracts/${contract.id}/evidence/${snapshotId}/verify`);
    if (activeContractForDecision !== selection) return;
    const signer = state.signing;
    if (state.snapshot_id !== snapshotId || state.stream_id !== contract.id || !signer ||
        signer.snapshot_sha256 !== contract.submission_snapshot.sha256) {
      label.textContent = 'This submission has no verified individual signature.';
      return;
    }
    const identity = `${signer.associate_name} · Associate · ${signer.organization_name || signer.organization_id} · ${signer.signed_at}`;
    const attrCard = document.getElementById('associateAttributionCard');
    if (attrCard) {
      const findings = selection.findings || [];
      const editedCount = findings.filter(f => f.associate_replacement != null).length;
      const acceptedCount = findings.filter(f => f.status === 'accepted').length;
      const dismissedCount = findings.filter(f => f.status === 'dismissed').length;
      const commentCount = findings.reduce((sum, f) => sum + (f.comments?.length || 0), 0);
      document.getElementById('attrAssociateName').textContent = signer.associate_name || 'Associate';
      document.getElementById('attrAssociateEmail').textContent = signer.associate_email ? `(${signer.associate_email})` : '';
      document.getElementById('attrChangesSummary').textContent = `Changes in this submission: ${acceptedCount} accepted · ${dismissedCount} dismissed · ${editedCount} manual clause rewrite(s) · ${commentCount} comment(s)`;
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
      label.textContent = `${identity} · awaiting independent checkpoint. Refresh to verify.`;
      retry.hidden = false;
      return;
    }
    label.textContent = `${identity} · verified local signature and checkpoint · signed revision ${signer.review_revision}${signer.status === 'VERIFIED_HISTORICAL_KEY_REVOKED' ? ' · key revoked' : ''}`;
    if (state.final_report_sha256 && ['approved', 'rejected'].includes(contract.status)) {
      selection.finalSnapshot = snapshotId;
      document.getElementById('partnerExportReportBtn').disabled = false;
      document.getElementById('partnerEvidenceBundleBtn').hidden = false;
      document.getElementById('partnerFinalReportStatus').textContent = `Final Report Available · v${state.final_report.version} · ${state.final_report.issued_at} · Verified through checkpoint${state.final_report.historical ? ' · Historical artifact' : ''}`;
    }
    if (decisionRole === 'partner' && contract.status === 'escalated' && signer.status === 'VERIFIED_LOCAL_SIGNATURE' &&
        signer.review_revision === contract.review_revision) {
      if (signer.partner_id === decisionUserId) {
        const material = state.material_findings || [];
        if (material.length) {
          document.getElementById('materialRiskPanel').hidden = false;
          document.getElementById('materialRiskSummary').textContent = 'Material findings require acknowledgment and a written rationale for approval. ' +
            material.map(f => `F${String(f.number).padStart(2, '0')} ${formatClauseTitle(f.category)} (${f.severity}, ${f.disposition}${f.source_review_required ? ', source review required' : ''})`).join(' · ');
        }
        setDecisionTarget({ id: contract.id, review_revision: contract.review_revision, snapshot_id: snapshotId, material: material.length });
      } else {
        label.textContent += ' · assigned to a different Partner';
      }
    }
  } catch (error) {
    if (activeContractForDecision === selection) {
      label.textContent = `Unable to verify the submission. ${error.message}`;
      retry.hidden = false;
    }
  }
}

function setupDecisionButtons() {
  const modalEl = document.getElementById('decisionModal');
  setDecisionTarget(null);
  document.getElementById('verifySubmissionAgainBtn').addEventListener('click', () => {
    const selection = activeContractForDecision;
    if (selection?.displayed) openDecisionModal(selection.id);
  });
  modalEl.addEventListener('hide.bs.modal', () => {
    activeContractForDecision = null;
    setDecisionTarget(null);
  });

  for (const [buttonId, action, message] of decisionActions) {
    document.getElementById(buttonId).addEventListener('click', async () => {
      const target = decisionTarget;
      const selection = activeContractForDecision;
      if (!target) return;
      const note = document.getElementById('partnerNoteInput').value.trim();
      const acknowledge = action === 'approve' && target.material > 0;
      if (acknowledge && (!note || !document.getElementById('acknowledgeMaterialRisks').checked)) {
        showToast('Acknowledge the material findings and enter the approval rationale.', 'warning');
        return;
      }
      if (action !== 'approve' && !note) {
        showToast('Please provide a decision note.', 'warning');
        return;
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
        if (activeContractForDecision === selection) window.bootstrap.Modal.getOrCreateInstance(modalEl).hide();
        await loadContracts();
      } catch (err) {
        if (activeContractForDecision !== selection) return;
        setDecisionTarget(target);
        showToast('Decision failed: ' + err.message, 'danger');
      }
    });
  }

  const exportBtn = document.getElementById('partnerExportReportBtn');
  for (const [button, artifact, filename] of [[exportBtn, 'report', 'Clausify-Final-Review.pdf'],
    [document.getElementById('partnerEvidenceBundleBtn'), 'export', 'Clausify-Evidence.tar']]) {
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
        showToast(artifact === 'report' ? 'Verified final report downloaded.' : 'Evidence bundle downloaded.', 'success');
      } catch (err) {
        showToast('Failed to export report: ' + err.message, 'danger');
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
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}
