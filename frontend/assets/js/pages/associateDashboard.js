/**
 * Associate Dashboard (Matters) Page Controller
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

const esc = (s) => (window.UI ? window.UI.escapeHtml(s) : String(s ?? ''));

document.addEventListener('DOMContentLoaded', async () => {
  const user = requireAuth(['associate', 'partner', 'admin']);
  if (!user) return;

  renderNavbar('associate-dashboard');

  setupUploadZone();
  setupFilterTabs();
  setupSearch();

  await loadTemplates();
  await loadContracts();
  startSafetyPolling();
});

function setupUploadZone() {
  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('fileInput');
  const browseBtn = document.getElementById('browseBtn');
  const dropzoneHint = document.getElementById('dropzoneHint');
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
      dropzone.style.borderColor = 'var(--accent)';
    });
  });

  ['dragleave', 'drop'].forEach((eventName) => {
    dropzone.addEventListener(eventName, (e) => {
      e.preventDefault();
      dropzone.style.borderColor = 'var(--border-strong)';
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
      showToast('Select valid PDF files.', 'error');
      return;
    }

    if (validPdfs.length > 10) {
      showToast('Maximum 10 contracts per batch.', 'info');
      selectedFiles = validPdfs.slice(0, 10);
    } else {
      selectedFiles = validPdfs;
    }

    if (selectedFiles.length === 1) {
      const f = selectedFiles[0];
      selectedFileName.textContent = `${f.name} (${(f.size / (1024 * 1024)).toFixed(2)} MB)`;
    } else {
      selectedFileName.textContent = `${selectedFiles.length} PDFs selected`;
    }

    if (dropzoneHint) dropzoneHint.classList.add('hidden');
    selectedFileName.classList.remove('hidden');
    startUploadBtn.disabled = false;
  }

  uploadForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!selectedFiles || selectedFiles.length === 0) {
      showToast('Select at least one PDF file.', 'info');
      return;
    }

    const templateSelect = document.getElementById('templateSelect');
    const templateId = templateSelect.value;
    if (!templateId) {
      showToast('Select a playbook.', 'info');
      return;
    }

    const uploadSpinner = document.getElementById('uploadSpinner');
    const uploadBtnText = document.getElementById('uploadBtnText');
    const statusMsg = document.getElementById('uploadStatusMessage');

    startUploadBtn.disabled = true;
    uploadSpinner.classList.remove('hidden');
    uploadBtnText.textContent = selectedFiles.length > 1 ? 'Uploading batch...' : 'Uploading...';
    statusMsg.textContent = 'Starting analysis...';

    try {
      if (selectedFiles.length === 1) {
        const titleInput = document.getElementById('contractTitleInput');
        const title = titleInput.value.trim() || selectedFiles[0].name.replace(/\.[^/.]+$/, '');
        const formData = new FormData();
        formData.append('file', selectedFiles[0]);
        formData.append('title', title);
        formData.append('template_id', templateId);

        await api.upload('/contracts', formData);
        showToast('Contract uploaded and queued for analysis.', 'success');
      } else {
        const formData = new FormData();
        selectedFiles.forEach((file) => formData.append('files', file));
        formData.append('template_id', templateId);

        const batchRes = await api.upload('/contracts/batch', formData);
        showToast(`Queued ${batchRes.succeeded} documents (${batchRes.failed} skipped).`, 'info');
      }

      selectedFiles = [];
      fileInput.value = '';
      const titleInput = document.getElementById('contractTitleInput');
      if (titleInput) titleInput.value = '';
      selectedFileName.classList.add('hidden');
      if (dropzoneHint) dropzoneHint.classList.remove('hidden');
      statusMsg.textContent = '';
      uploadSpinner.classList.add('hidden');
      uploadBtnText.textContent = 'Run analysis';

      await loadContracts();
    } catch (err) {
      showToast(err.message || 'Upload failed.', 'error');
      statusMsg.textContent = err.message || 'Upload failed.';
      startUploadBtn.disabled = false;
      uploadSpinner.classList.add('hidden');
      uploadBtnText.textContent = 'Run analysis';
    }
  });
}

async function loadTemplates() {
  const select = document.getElementById('templateSelect');
  try {
    const res = await api.get('/templates', { status: 'active' });
    const seen = new Set();
    const templates = (Array.isArray(res) ? res : (res.templates || [])).filter((template) => {
      if (template.status !== 'active') return false;
      if (!template.selection_fingerprint) return true;
      const key = JSON.stringify([template.organization_id, template.name, template.version, template.selection_fingerprint]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    if (!templates.length) {
      select.innerHTML = '<option value="">No active playbooks</option>';
      return;
    }

    select.replaceChildren(
      new Option('Choose a playbook', ''),
      ...templates.map((t) => new Option(`${t.name} (v${t.version})`, t.id))
    );
    if (templates.length === 1) select.value = templates[0].id;
  } catch (err) {
    select.innerHTML = '<option value="">Failed to load playbooks</option>';
    showToast('Failed to load playbooks: ' + err.message, 'error');
  }
}

async function loadContracts() {
  try {
    const res = await api.get('/contracts');
    contractsList = Array.isArray(res) ? res : (res.contracts || []);
    renderContractsTable();
    syncProgressStreams();
  } catch (err) {
    showToast('Failed to load matters: ' + err.message, 'error');
  }
}

function syncProgressStreams() {
  const inFlightContracts = contractsList.filter(
    (c) => c.status === 'uploaded' || c.status === 'processing'
  );
  const inFlightIds = new Set(inFlightContracts.map((c) => c.id));

  for (const [id, es] of activeEventSources.entries()) {
    if (!inFlightIds.has(id)) {
      es.close();
      activeEventSources.delete(id);
    }
  }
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
          showToast('Analysis complete.', 'success');
        } else {
          showToast(`Analysis failed: ${data.message || 'Unknown error'}`, 'error');
        }
        loadContracts();
      }
    } catch (err) {
      console.error('[Progress parse error]', err);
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

  const pct = Math.max(0, Math.min(100, Number(data.progress) || 0));
  cell.innerHTML = `
    <div style="min-width:140px; display:flex; flex-direction:column; gap:4px;">
      <span class="status-text text-xs"><span class="dot dot-warn"></span>Analyzing ${pct}%</span>
      <div class="progress"><div class="progress-bar" style="width:${pct}%;"></div></div>
    </div>
  `;
}

function setupFilterTabs() {
  const tabs = document.querySelectorAll('.filter-tab');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      tabs.forEach((t) => t.classList.remove('is-active', 'active'));
      tab.classList.add('is-active');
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

  if (activeFilter !== 'all') {
    filtered = filtered.filter((c) => c.status === activeFilter);
  }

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
        <td colspan="7"><div class="empty-state">No matters match your filter.</div></td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = filtered
    .map((c) => {
      let riskHtml = '<span class="text-muted">—</span>';
      if (c.overall_risk_score !== null && c.overall_risk_score !== undefined) {
        const dotClass = c.overall_risk_score >= 67 ? 'dot-high' : (c.overall_risk_score >= 34 ? 'dot-med' : 'dot-low');
        riskHtml = `<span class="status-text" style="justify-content:flex-end; font-variant-numeric:tabular-nums;">${c.overall_risk_score} <span class="dot ${dotClass}" aria-hidden="true"></span></span>`;
      }

      let statusHtml = '';
      switch (c.status) {
        case 'uploaded':
        case 'processing':
          statusHtml = '<span class="status-text"><span class="dot dot-warn"></span>Analyzing</span>';
          break;
        case 'analyzed':
        case 'in_review':
          statusHtml = '<span class="status-text"><span class="dot"></span>In review</span>';
          break;
        case 'escalated':
          statusHtml = '<span class="status-text"><span class="dot dot-warn"></span>Escalated</span>';
          break;
        case 'approved':
          statusHtml = '<span class="status-text"><span class="dot dot-ok"></span>Approved</span>';
          break;
        case 'rejected':
          statusHtml = '<span class="status-text"><span class="dot dot-down"></span>Rejected</span>';
          break;
        case 'failed':
          statusHtml = `<span class="status-text" title="${esc(c.failure_reason || 'Analysis failed')}"><span class="dot dot-down"></span>Failed</span>`;
          break;
        default:
          statusHtml = `<span class="status-text"><span class="dot"></span>${esc(c.status)}</span>`;
      }

      const dateStr = c.created_at ? new Date(c.created_at).toLocaleDateString([], { month: 'short', day: 'numeric' }) : '—';
      const changesRequested = c.changes_requested === true;
      const reviewLink = `/associate/review.html?id=${encodeURIComponent(c.id)}${changesRequested ? '#partnerFeedback' : ''}`;

      return `
        <tr data-contract-id="${esc(c.id)}">
          <td>
            <div style="font-weight:500;">${esc(c.title || c.original_filename)}</div>
            <div class="text-xs text-muted">${esc(c.original_filename)}</div>
          </td>
          <td class="text-muted">${esc(c.template_name || 'Standard playbook')}</td>
          <td id="status-cell-${esc(c.id)}">
            ${statusHtml}
            ${changesRequested ? '<div class="text-xs sev-med-text" style="margin-top:2px;">Changes requested</div>' : ''}
          </td>
          <td class="table-num">${riskHtml}</td>
          <td class="table-num text-muted">${c.page_count || 1}</td>
          <td class="text-muted" style="white-space:nowrap;">${dateStr}</td>
          <td class="table-actions">
            <a href="${reviewLink}" class="link">${changesRequested ? 'View feedback' : 'Open'}</a>
            ${['analyzed', 'in_review', 'failed'].includes(c.status) ? `<button type="button" class="btn btn-ghost btn-sm reanalyze-btn" data-id="${esc(c.id)}" style="margin-left:8px;">Re-run</button>` : ''}
          </td>
        </tr>
      `;
    })
    .join('');

  document.querySelectorAll('.reanalyze-btn').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      const contractId = btn.getAttribute('data-id');
      btn.disabled = true;
      try {
        await api.post(`/contracts/${contractId}/reanalyze`);
        showToast('Analysis restarted.', 'info');
        await loadContracts();
      } catch (err) {
        showToast('Failed to restart analysis: ' + err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function startSafetyPolling() {
  if (pollInterval) clearInterval(pollInterval);
  pollInterval = setInterval(async () => {
    const hasProcessing = contractsList.some((c) => c.status === 'uploaded' || c.status === 'processing');
    if (hasProcessing && activeEventSources.size === 0) {
      await loadContracts();
    }
  }, 15000);
}
