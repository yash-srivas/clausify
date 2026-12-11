/**
 * Associate Dashboard Page Controller
 */

import { api } from '../api.js';
import { requireAuth, renderNavbar, getToken } from '../auth.js';
import { showToast } from '../toast.js';

let contractsList = [];
let activeFilter = 'all';
let searchQuery = '';
let pollInterval = null;
let selectedFiles = [];
const activeEventSources = new Map();

document.addEventListener('DOMContentLoaded', async () => {
  const user = requireAuth(['associate', 'partner', 'admin']);
  if (!user) return;

  renderNavbar('associate-dashboard');

  setupUploadZone();
  setupFilterTabs();
  setupSearch();

  await loadTemplates();
  await loadContracts();

  // Safety fallback polling (low frequency 15s instead of aggressive 3s polling)
  startSafetyPolling();
});

function setupUploadZone() {
  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('fileInput');
  const browseBtn = document.getElementById('browseBtn');
  const selectedFileName = document.getElementById('selectedFileName');
  const startUploadBtn = document.getElementById('startUploadBtn');
  const uploadForm = document.getElementById('uploadForm');

  browseBtn.addEventListener('click', () => fileInput.click());

  fileInput.addEventListener('change', (e) => {
    if (e.target.files && e.target.files.length > 0) {
      handleFilesSelected(Array.from(e.target.files));
    }
  });

  ['dragenter', 'dragover'].forEach((eventName) => {
    dropzone.addEventListener(eventName, (e) => {
      e.preventDefault();
      dropzone.classList.add('bg-primary-subtle', 'border-primary');
    });
  });

  ['dragleave', 'drop'].forEach((eventName) => {
    dropzone.addEventListener(eventName, (e) => {
      e.preventDefault();
      dropzone.classList.remove('bg-primary-subtle', 'border-primary');
    });
  });

  dropzone.addEventListener('drop', (e) => {
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      handleFilesSelected(Array.from(e.dataTransfer.files));
    }
  });

  function handleFilesSelected(files) {
    const validPdfs = files.filter(
      (f) => f.name.toLowerCase().endsWith('.pdf') || f.type === 'application/pdf'
    );

    if (validPdfs.length === 0) {
      showToast('Please select valid PDF file(s).', 'danger');
      return;
    }

    if (validPdfs.length > 10) {
      showToast('Maximum 10 contracts can be uploaded in one batch.', 'warning');
      selectedFiles = validPdfs.slice(0, 10);
    } else {
      selectedFiles = validPdfs;
    }

    if (selectedFiles.length === 1) {
      const f = selectedFiles[0];
      selectedFileName.textContent = `Selected: ${f.name} (${(f.size / (1024 * 1024)).toFixed(2)} MB)`;
    } else {
      selectedFileName.textContent = `Selected: ${selectedFiles.length} contracts for batch analysis`;
    }

    selectedFileName.classList.remove('d-none');
    startUploadBtn.disabled = false;
  }

  uploadForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!selectedFiles || selectedFiles.length === 0) {
      showToast('Please select at least one PDF file first.', 'warning');
      return;
    }

    const templateSelect = document.getElementById('templateSelect');
    const templateId = templateSelect.value;
    if (!templateId) {
      showToast('Please select a benchmark safe template.', 'warning');
      return;
    }

    const uploadSpinner = document.getElementById('uploadSpinner');
    const uploadBtnText = document.getElementById('uploadBtnText');
    const statusMsg = document.getElementById('uploadStatusMessage');

    startUploadBtn.disabled = true;
    uploadSpinner.classList.remove('d-none');
    uploadBtnText.textContent = selectedFiles.length > 1 ? 'Uploading Batch...' : 'Uploading & Ingesting...';
    statusMsg.innerHTML = '<span class="text-primary"><i class="bi bi-gear-wide-connected me-1 spin-icon"></i> Initiating document analysis pipeline...</span>';

    try {
      if (selectedFiles.length === 1) {
        // Single upload
        const titleInput = document.getElementById('contractTitleInput');
        const title = titleInput.value.trim() || selectedFiles[0].name.replace(/\.[^/.]+$/, '');

        const formData = new FormData();
        formData.append('file', selectedFiles[0]);
        formData.append('title', title);
        formData.append('template_id', templateId);

        await api.upload('/contracts', formData);
        showToast('Contract uploaded and analysis initiated successfully!', 'success');
      } else {
        // Batch upload
        const formData = new FormData();
        selectedFiles.forEach((file) => {
          formData.append('files', file);
        });
        formData.append('template_id', templateId);

        const batchRes = await api.upload('/contracts/batch', formData);
        showToast(`Batch queued: ${batchRes.succeeded} documents queued, ${batchRes.failed} skipped.`, 'info');
      }

      // Reset form
      selectedFiles = [];
      fileInput.value = '';
      const titleInput = document.getElementById('contractTitleInput');
      if (titleInput) titleInput.value = '';
      selectedFileName.classList.add('d-none');
      statusMsg.innerHTML = '<span class="text-success"><i class="bi bi-check-circle me-1"></i> Analysis in progress. Live updates streaming below.</span>';
      uploadSpinner.classList.add('d-none');
      uploadBtnText.textContent = 'Upload & Run AI Risk Analysis';

      // Reload contracts
      await loadContracts();
    } catch (err) {
      showToast(err.message || 'Failed to upload contract.', 'danger');
      statusMsg.innerHTML = `<span class="text-danger"><i class="bi bi-exclamation-triangle me-1"></i> ${err.message}</span>`;
      startUploadBtn.disabled = false;
      uploadSpinner.classList.add('d-none');
      uploadBtnText.textContent = 'Upload & Run AI Risk Analysis';
    }
  });
}

async function loadTemplates() {
  const select = document.getElementById('templateSelect');
  try {
    const res = await api.get('/templates', { status: 'active' });
    const seen = new Set();
    const templates = (Array.isArray(res) ? res : (res.templates || [])).filter(template => {
      if (template.status !== 'active') return false;
      if (!template.selection_fingerprint) return true;
      const key = JSON.stringify([template.organization_id, template.name, template.version, template.selection_fingerprint]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (!templates || templates.length === 0) {
      select.innerHTML = '<option value="">No active templates found</option>';
      return;
    }

    select.replaceChildren(new Option('Choose a benchmark playbook', ''), ...templates.map(t =>
      new Option(`${t.name} — v${t.version} · ${t.clause_count ?? 0} clauses`, t.id)));
    if (templates.length === 1) select.value = templates[0].id;
  } catch (err) {
    select.innerHTML = '<option value="">Failed to load templates</option>';
    showToast('Failed to load benchmark templates: ' + err.message, 'danger');
  }
}

async function loadContracts() {
  try {
    const res = await api.get('/contracts');
    contractsList = Array.isArray(res) ? res : (res.contracts || []);
    renderContractsTable();
    syncProgressStreams();
  } catch (err) {
    showToast('Failed to fetch contracts: ' + err.message, 'danger');
  }
}

function syncProgressStreams() {
  const inFlightContracts = contractsList.filter(
    (c) => c.status === 'uploaded' || c.status === 'processing'
  );

  const inFlightIds = new Set(inFlightContracts.map((c) => c.id));

  // Close completed streams
  for (const [id, es] of activeEventSources.entries()) {
    if (!inFlightIds.has(id)) {
      es.close();
      activeEventSources.delete(id);
    }
  }

  // Subscribe to newly in-flight contracts
  inFlightContracts.forEach((c) => trackContractProgress(c.id));
}

function trackContractProgress(contractId) {
  if (activeEventSources.has(contractId)) return;

  const token = getToken() || api.getToken();
  if (!token) return;

  const es = new EventSource(`/api/contracts/${contractId}/progress?token=${encodeURIComponent(token)}`);
  activeEventSources.set(contractId, es);

  es.addEventListener('progress', (e) => {
    try {
      const data = JSON.parse(e.data);
      updateRowProgress(data);

      if (data.stage === 'COMPLETED' || data.stage === 'FAILED') {
        es.close();
        activeEventSources.delete(contractId);

        if (data.stage === 'COMPLETED') {
          showToast(`Analysis completed (Risk Score: ${data.details?.overall_risk_score ?? data.overall_risk_score ?? 'Evaluated'})`, 'success');
        } else {
          showToast(`Analysis failed: ${data.message}`, 'danger');
        }
        loadContracts();
      }
    } catch (err) {
      console.error('[SSE Progress Parse Error]', err);
    }
  });

  es.onerror = () => {
    es.close();
    activeEventSources.delete(contractId);
  };
}

function updateRowProgress(data) {
  const cell = document.getElementById(`status-cell-${data.contractId}`);
  if (!cell) return;
  if (data.stage === 'COMPLETED' || data.stage === 'FAILED') return;

  cell.innerHTML = `
    <div class="d-flex flex-column gap-1">
      <span class="clay-badge clay-badge-processing">
        <span class="spinner-border spinner-border-sm" style="width: 0.75rem; height: 0.75rem;" role="status"></span>
        ${data.stage} (${data.progress}%)
      </span>
      <span class="text-muted text-truncate" style="font-size: 0.72rem; max-width: 150px;" title="${data.message || ''}">${data.message || ''}</span>
    </div>
  `;
}

function setupFilterTabs() {
  const tabs = document.querySelectorAll('.filter-tab');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      tabs.forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      activeFilter = tab.getAttribute('data-filter');
      renderContractsTable();
    });
  });
}

function setupSearch() {
  const searchInput = document.getElementById('searchInput');
  searchInput.addEventListener('input', (e) => {
    searchQuery = e.target.value.toLowerCase().trim();
    renderContractsTable();
  });
}

function renderContractsTable() {
  const tbody = document.getElementById('contractsTableBody');

  let filtered = contractsList;

  // Filter by tab
  if (activeFilter !== 'all') {
    filtered = filtered.filter((c) => c.status === activeFilter);
  }

  // Filter by search
  if (searchQuery) {
    filtered = filtered.filter(
      (c) =>
        (c.title && c.title.toLowerCase().includes(searchQuery)) ||
        (c.original_filename && c.original_filename.toLowerCase().includes(searchQuery))
    );
  }

  if (filtered.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="7" class="text-center py-4 text-muted">
          <i class="bi bi-inbox fs-4 d-block mb-1"></i>
          No contracts found matching the criteria.
        </td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = filtered
    .map((c) => {
      // Risk Badge / Score
      let riskHtml = '<span class="text-muted small fw-medium">Pending...</span>';
      if (c.overall_risk_score !== null && c.overall_risk_score !== undefined) {
        let badgeClass = 'badge-risk-low';
        let band = 'LOW RISK';
        if (c.overall_risk_score >= 67) {
          badgeClass = 'badge-risk-high';
          band = 'HIGH RISK';
        } else if (c.overall_risk_score >= 34) {
          badgeClass = 'badge-risk-medium';
          band = 'MEDIUM RISK';
        }
        riskHtml = `
          <div class="d-flex align-items-center gap-2 text-nowrap">
            <span class="badge ${badgeClass} px-3 py-1 fs-6">${c.overall_risk_score}</span>
            <span class="small fw-bold text-secondary text-nowrap">${band}</span>
          </div>
        `;
      }

      // Status Badge
      let statusBadge = '';
      switch (c.status) {
        case 'uploaded':
        case 'processing':
          statusBadge = `
            <span class="clay-badge clay-badge-processing">
              <span class="spinner-border spinner-border-sm" style="width: 0.75rem; height: 0.75rem;" role="status"></span>
              ANALYZING
            </span>
          `;
          break;
        case 'analyzed':
        case 'in_review':
          statusBadge = '<span class="clay-badge clay-badge-in-review"><i class="bi bi-clock-history"></i> IN REVIEW</span>';
          break;
        case 'escalated':
          statusBadge = '<span class="clay-badge clay-badge-escalated"><i class="bi bi-exclamation-octagon"></i> ESCALATED</span>';
          break;
        case 'approved':
          statusBadge = '<span class="clay-badge clay-badge-approved"><i class="bi bi-check-circle-fill"></i> APPROVED</span>';
          break;
        case 'rejected':
          statusBadge = '<span class="clay-badge clay-badge-rejected"><i class="bi bi-x-circle-fill"></i> REJECTED</span>';
          break;
        case 'failed':
          statusBadge = `<span class="clay-badge clay-badge-escalated" title="${c.failure_reason || 'Analysis failed'}"><i class="bi bi-exclamation-triangle"></i> FAILED</span>`;
          break;
        default:
          statusBadge = `<span class="clay-badge bg-secondary-subtle">${c.status}</span>`;
      }

      const dateStr = c.created_at ? new Date(c.created_at).toLocaleDateString([], { month: 'short', day: 'numeric' }) : '--';
      const changesRequested = c.changes_requested === true;
      const reviewLink = `/associate/review.html?id=${encodeURIComponent(c.id)}${changesRequested ? '#partnerFeedback' : ''}`;

      return `
        <tr data-contract-id="${c.id}">
          <td>
            <div class="fw-bold text-dark fs-6 mb-1">${c.title || c.original_filename}</div>
            <div class="text-muted small text-truncate d-flex align-items-center gap-1" style="max-width: 280px;">
              <i class="bi bi-file-earmark-pdf text-danger fs-6"></i>
              <span>${c.original_filename}</span>
            </div>
          </td>
          <td>
            <span class="badge bg-white text-secondary border px-2 py-1 fw-semibold shadow-xs">
              <i class="bi bi-bookmark-check text-primary me-1"></i>${c.template_name || 'Standard Safe Template'}
            </span>
          </td>
          <td id="status-cell-${c.id}">${statusBadge}${changesRequested ? '<span class="d-block small fw-semibold text-warning-emphasis mt-1">Changes requested</span>' : ''}</td>
          <td>${riskHtml}</td>
          <td><span class="badge bg-light text-secondary border px-2 py-1">${c.page_count || 1} pgs</span></td>
          <td class="small text-muted fw-medium">${dateStr}</td>
          <td class="text-end">
            <div class="d-flex justify-content-end align-items-center gap-2">
              <a href="${reviewLink}" class="btn btn-primary btn-sm px-3 py-1 shadow-sm d-inline-flex align-items-center gap-1" title="Open Review Workspace">
                <i class="bi bi-search"></i>
                <span>${changesRequested ? 'View feedback' : 'Review'}</span>
              </a>
              ${['analyzed', 'in_review', 'failed'].includes(c.status) ? `<button class="btn btn-outline-secondary btn-sm reanalyze-btn p-1 px-2" data-id="${c.id}" title="Re-run AI Analysis">
                <i class="bi bi-arrow-repeat"></i>
              </button>` : ''}
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  // Attach reanalyze buttons
  document.querySelectorAll('.reanalyze-btn').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      const contractId = btn.getAttribute('data-id');
      btn.disabled = true;
      try {
        await api.post(`/contracts/${contractId}/reanalyze`);
        showToast('Analysis restarted for contract.', 'info');
        await loadContracts();
      } catch (err) {
        showToast('Failed to restart analysis: ' + err.message, 'danger');
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function startSafetyPolling() {
  if (pollInterval) clearInterval(pollInterval);
  // Low-frequency safety poll (15s) in case SSE is blocked by an aggressive client proxy
  pollInterval = setInterval(async () => {
    const hasProcessing = contractsList.some((c) => c.status === 'uploaded' || c.status === 'processing');
    if (hasProcessing && activeEventSources.size === 0) {
      await loadContracts();
    }
  }, 15000);
}
