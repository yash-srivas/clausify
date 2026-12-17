/**
 * Associate Contract Review Workspace Controller
 */

import { api } from '../api.js';
import { requireAuth, renderNavbar, getToken } from '../auth.js';
import { showToast } from '../toast.js';
import { PdfViewer } from '../pdfViewer.js';
import { FindingsPanel } from '../findingsPanel.js';

let pdfViewer = null;
let findingsPanel = null;
let currentScale = 1.15;

function showPartnerFeedback(user, contract, approvals = []) {
  const panel = document.getElementById('partnerFeedback');
  const decision = approvals[0];
  if (user.role !== 'associate' || !['in_review', 'analyzed'].includes(contract.status) ||
      decision?.decision !== 'changes_requested' || decision.contract_id !== contract.id) {
    panel.hidden = true;
    return;
  }
  document.getElementById('partnerFeedbackAuthor').textContent = decision.decided_by_name || 'Partner';
  const time = document.getElementById('partnerFeedbackTime');
  time.dateTime = decision.decided_at;
  time.textContent = new Date(decision.decided_at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  document.getElementById('partnerFeedbackNote').textContent = decision.note || 'No written feedback was recorded.';
  panel.hidden = false;
  if (window.location.hash === '#partnerFeedback') panel.scrollIntoView({ block: 'start' });
}

document.addEventListener('DOMContentLoaded', async () => {
  const user = requireAuth(['associate', 'partner', 'admin']);
  if (!user) return;

  renderNavbar('associate-dashboard');

  const params = new URLSearchParams(window.location.search);
  const contractId = params.get('id');

  if (!contractId) {
    showToast('No contract ID provided.', 'danger');
    setTimeout(() => {
      window.location.href = '/associate/dashboard.html';
    }, 1500);
    return;
  }

  // Initialize Components
  findingsPanel = new FindingsPanel('findingsPanelContainer', {
    canSubmit: user.role === 'associate',
    onSubmitted: () => { document.getElementById('partnerFeedback').hidden = true; },
    onSelectFinding: (findingId, page) => {
      if (pdfViewer) {
        pdfViewer.scrollToFinding(findingId, page);
      }
    },
    onStatusChange: (findingId, newStatus) => {
      // Re-apply highlights if status changed
      if (pdfViewer) {
        pdfViewer.applyAllHighlights();
      }
    },
  });

  pdfViewer = new PdfViewer('pdfViewerContainer', {
    initialScale: currentScale,
    onFindingClick: (findingId) => {
      if (findingsPanel) {
        findingsPanel.focusFinding(findingId);
      }
    },
  });

  setupZoomControls();
  setupReportExport(contractId);
  setupMobileTabs();

  try {
    console.log('[Review] 1. Fetching contract metadata & findings...');
    const [contractRes, findingsRes] = await Promise.all([
      api.get(`/contracts/${contractId}`),
      api.get(`/contracts/${contractId}/findings`),
    ]);
    const contract = { ...contractRes.contract, ...findingsRes.contract };
    const findings = findingsRes.findings || [];
    console.log('[Review] 2. Findings received:', findings.length);

    // Update Header Toolbar & Playbook label
    document.getElementById('docTitle').textContent = contract.title || contract.original_filename;
    document.getElementById('pageCountBadge').textContent = `${contract.page_count || 1} pages`;
    const playbookLabel = document.getElementById('subnavPlaybookLabel');
    if (playbookLabel) {
      playbookLabel.textContent = contract.analysis_context?.playbook?.name || contract.template_name || '';
    }

    // Display the saved decision before enabling edits or signing controls.
    showPartnerFeedback(user, contract, contractRes.approvals);
    findingsPanel.setData(contract, findings);
    showReportStatus(contractId, contract);

    // 3. Fetch PDF bytes and load into viewer
    console.log('[Review] 3. Fetching PDF blob...');
    const pdfEndpoint = contract.submission_snapshot?.id
      ? `/contracts/${contractId}/evidence/${contract.submission_snapshot.id}/pdf`
      : `/contracts/${contractId}/file`;
    const pdfBlob = await api.getBlob(pdfEndpoint);
    console.log('[Review] 4. Got PDF blob, size:', pdfBlob.size);
    const arrayBuffer = await pdfBlob.arrayBuffer();
    console.log('[Review] 5. ArrayBuffer size:', arrayBuffer.byteLength);
    await pdfViewer.loadDocument({ data: new Uint8Array(arrayBuffer) });
    console.log('[Review] 6. Document loaded into pdfViewer!');

    // 4. Set findings in PDF viewer for highlights
    pdfViewer.setFindings(findings);
    console.log('[Review] 7. Highlights set!');
  } catch (err) {
    console.error('[Review] ERROR in associateReview:', err.message, err.stack);
    showToast('Failed to load contract workspace: ' + err.message, 'danger');
    const container = document.getElementById('findingsPanelContainer');
    if (container) {
      container.innerHTML = `
        <div class="empty-state">
          <h2 class="h3">Workspace error</h2>
          <p data-workspace-error class="text-muted"></p>
          <a href="/associate/dashboard.html" class="btn btn-secondary btn-sm">Back to matters</a>
        </div>
      `;
      container.querySelector('[data-workspace-error]').textContent = err.message;
    }
  }
});

function setupMobileTabs() {
  const tabs = document.querySelectorAll('#wsMobileTabs [data-ws-tab]');
  const docPane = document.getElementById('wsDocPane');
  const findingsPane = document.getElementById('wsFindingsPane');
  if (!tabs.length || !docPane || !findingsPane) return;

  function setTab(name) {
    tabs.forEach((t) => t.classList.toggle('is-active', t.getAttribute('data-ws-tab') === name));
    docPane.setAttribute('data-mobile-hidden', name === 'doc' ? 'false' : 'true');
    findingsPane.setAttribute('data-mobile-hidden', name === 'findings' ? 'false' : 'true');
  }
  setTab('doc');
  tabs.forEach((t) => t.addEventListener('click', () => setTab(t.getAttribute('data-ws-tab'))));
}

function setupZoomControls() {
  const zoomInBtn = document.getElementById('zoomInBtn');
  const zoomOutBtn = document.getElementById('zoomOutBtn');
  const fitWidthBtn = document.getElementById('fitWidthBtn');
  const zoomLevel = document.getElementById('zoomLevel');

  function updateZoomLabel() {
    zoomLevel.textContent = `${Math.round(currentScale * 100)}%`;
  }

  zoomInBtn.addEventListener('click', async () => {
    if (currentScale < 2.2) {
      currentScale += 0.15;
      updateZoomLabel();
      if (pdfViewer) await pdfViewer.setZoom(currentScale);
    }
  });

  zoomOutBtn.addEventListener('click', async () => {
    if (currentScale > 0.6) {
      currentScale -= 0.15;
      updateZoomLabel();
      if (pdfViewer) await pdfViewer.setZoom(currentScale);
    }
  });

  fitWidthBtn.addEventListener('click', async () => {
    currentScale = 1.15;
    updateZoomLabel();
    if (pdfViewer) await pdfViewer.setZoom(currentScale);
  });
}

function reportLabel(contract) {
  if (contract?.submission_snapshot?.final_report) return 'Download Final Report';
  return ['approved', 'rejected'].includes(contract?.status) ? 'Final Report Unavailable' : 'Download Review Preview';
}

function showReportStatus(contractId, contract) {
  const button = document.getElementById('exportReportBtn');
  const status = document.getElementById('finalReportStatus');
  const label = reportLabel(contract);
  button.textContent = label;
  button.title = label;
  button.disabled = label === 'Final Report Unavailable';
  if (label !== 'Download Final Report') return;
  document.getElementById('exportEvidenceBundleBtn').hidden = false;
  const snapshot = contract.submission_snapshot.id;
  status.textContent = 'Final Report Available · Checking verification';
  api.get(`/contracts/${contractId}/evidence/${snapshot}/verify`).then(({ state, final_report: report }) => {
    if (!report) return;
    status.textContent = `Final Report Available · v${report.version} · ${report.issued_at} · ${state === 'VERIFIED_THROUGH_CHECKPOINT' ? 'Verified through checkpoint' : 'Awaiting checkpoint'}${report.historical ? ' · Historical artifact' : ''}`;
  }).catch(() => { status.textContent = 'Final Report Available · Verification unavailable'; });
}

function setupReportExport(contractId) {
  const exportBtn = document.getElementById('exportReportBtn');
  if (!exportBtn) return;

  const bundleBtn = document.getElementById('exportEvidenceBundleBtn');
  bundleBtn.addEventListener('click', async () => {
    const snapshot = findingsPanel?.contract?.submission_snapshot;
    if (!snapshot?.final_report) return;
    bundleBtn.disabled = true;
    try {
      const bundle = await api.getBlob(`/contracts/${contractId}/evidence/${snapshot.id}/export`);
      saveArtifact(bundle, `Clausify-Evidence-${snapshot.id}.tar`);
    } catch (error) {
      showToast('Evidence bundle download failed: ' + error.message, 'danger');
    } finally {
      bundleBtn.disabled = false;
    }
  });

  exportBtn.addEventListener('click', async () => {
    exportBtn.disabled = true;
    exportBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Exporting...';

    try {
      const token = getToken() || localStorage.getItem('token');
      const contract = findingsPanel?.contract;
      const snapshot = contract?.submission_snapshot?.final_report && contract.submission_snapshot.id;
      if (!snapshot && ['approved', 'rejected'].includes(contract?.status)) throw new Error('No finalized artifact was issued for this review.');
      const endpoint = snapshot ? `/api/contracts/${contractId}/evidence/${snapshot}/report` : `/api/contracts/${contractId}/report/pdf`;
      const res = await fetch(endpoint, {
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.error?.message || data?.message || `Export failed with HTTP ${res.status}`);
      }

      saveArtifact(await res.blob(), snapshot ? `Clausify-Final-Review-${snapshot}.pdf` : `Clausify-Executive-Report-${contractId.slice(0, 8)}.pdf`);

      showToast(snapshot ? 'Verified final report downloaded.' : 'Executive risk report downloaded.', 'success');
    } catch (err) {
      showToast('Failed to export executive report: ' + err.message, 'danger');
    } finally {
      exportBtn.disabled = false;
      exportBtn.textContent = reportLabel(findingsPanel?.contract);
    }
  });
}

function saveArtifact(blob, filename) {
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.URL.revokeObjectURL(url);
}
