/**
 * Partner Playbooks Controller
 */
import { api } from '../api.js';
import { requireAuth, renderNavbar } from '../auth.js';
import { showToast } from '../toast.js';

const STANDARD_CLAUSE_TYPES = [
  { type: 'limitation_of_liability', label: 'Limitation of liability', defaultTitle: 'Standard liability cap' },
  { type: 'indemnification', label: 'Indemnification', defaultTitle: 'Mutual indemnification' },
  { type: 'governing_law', label: 'Governing law and jurisdiction', defaultTitle: 'Governing law and jurisdiction' },
  { type: 'termination_notice', label: 'Termination notice', defaultTitle: 'Notice period for termination' },
  { type: 'data_privacy', label: 'Data privacy and security', defaultTitle: 'Data protection and security' },
  { type: 'intellectual_property', label: 'Intellectual property', defaultTitle: 'IP ownership and license' },
  { type: 'confidentiality', label: 'Confidentiality', defaultTitle: 'Confidential information' },
  { type: 'payment_terms', label: 'Payment terms', defaultTitle: 'Payment schedule and invoicing' },
  { type: 'warranty_disclaimer', label: 'Warranty and disclaimer', defaultTitle: 'Service warranties' },
  { type: 'force_majeure', label: 'Force majeure', defaultTitle: 'Force majeure exclusions' },
];

let templates = [];
let selectedTemplateId = null;
let currentTemplateData = null;
let canManageTemplates = false;
let isEditable = false;

const esc = (s) => (window.UI ? window.UI.escapeHtml(s) : String(s ?? ''));

document.addEventListener('DOMContentLoaded', async () => {
  const user = requireAuth(['partner', 'admin']);
  if (!user) return;
  canManageTemplates = user.role === 'partner' && Boolean(user.organization_id);
  const newBtn = document.getElementById('newPlaybookBtn');
  if (newBtn) newBtn.classList.toggle('hidden', !canManageTemplates);

  renderNavbar('partner-templates');

  setupCreateTemplate();
  setupSaveTemplate();
  setupActivateTemplate();
  setupVersionHistory();

  await loadTemplates();
});

function setDirty(dirty) {
  const bar = document.getElementById('dirtySaveBar');
  if (bar) bar.classList.toggle('hidden', !(dirty && isEditable));
}

async function loadTemplates() {
  const listGroup = document.getElementById('templatesListGroup');
  try {
    const res = await api.get('/templates');
    templates = Array.isArray(res) ? res : (res.templates || []);
    if (templates.length === 0) {
      listGroup.innerHTML = '<div class="text-muted text-sm">No playbooks found.</div>';
      return;
    }

    listGroup.innerHTML = templates
      .map(
        (t) => `
        <button type="button" class="pb-list-item template-item ${t.id === selectedTemplateId ? 'is-selected' : ''}" data-id="${esc(t.id)}">
          <span style="min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:500;">${esc(t.name)}</span>
          <span class="status-text text-xs text-muted"><span class="dot ${t.status === 'active' ? 'dot-ok' : ''}"></span>v${esc(t.version)}</span>
        </button>
      `
      )
      .join('');

    listGroup.querySelectorAll('.template-item').forEach((item) => {
      item.addEventListener('click', () => selectTemplate(item.getAttribute('data-id')));
    });

    if (!selectedTemplateId) {
      const active = templates.find((t) => t.status === 'active') || templates[0];
      if (active) selectTemplate(active.id);
    }
  } catch (err) {
    listGroup.innerHTML = `<div class="notice notice-error">${esc(err.message)}</div>`;
  }
}

async function selectTemplate(templateId) {
  selectedTemplateId = templateId;
  setDirty(false);

  document.querySelectorAll('.template-item').forEach((el) => {
    el.classList.toggle('is-selected', el.getAttribute('data-id') === templateId);
  });

  const loadingEl = document.getElementById('editorLoading');
  const contentEl = document.getElementById('editorContent');
  loadingEl.classList.remove('hidden');
  contentEl.classList.add('hidden');

  try {
    const res = await api.get(`/templates/${templateId}`);
    currentTemplateData = res.template ? { ...res.template, clauses: res.clauses || [] } : res;

    document.getElementById('templateTitle').textContent = currentTemplateData.name;
    document.getElementById('templateDescription').textContent =
      currentTemplateData.description || 'Standard commercial playbook.';

    const isActive = currentTemplateData.status === 'active';
    const statusBadge = document.getElementById('templateStatusBadge');
    statusBadge.innerHTML = `<span class="dot ${isActive ? 'dot-ok' : ''}"></span>${isActive ? 'Active' : esc(currentTemplateData.status || 'Draft')}`;

    document.getElementById('templateVersionBadge').textContent = `v${currentTemplateData.version}`;
    document.getElementById('templateLastUpdated').textContent = `Updated ${new Date(currentTemplateData.updated_at).toLocaleDateString()}`;

    isEditable = canManageTemplates && Boolean(currentTemplateData.organization_id);
    const activateBtn = document.getElementById('activateBtn');
    activateBtn.classList.toggle('hidden', !(isEditable && !isActive));

    renderClausesAccordion(currentTemplateData.clauses || []);
    if (!isEditable) {
      contentEl.querySelectorAll('input, textarea').forEach((input) => {
        input.disabled = true;
      });
    }

    loadingEl.classList.add('hidden');
    contentEl.classList.remove('hidden');
  } catch (err) {
    loadingEl.innerHTML = `<div class="notice notice-error">${esc(err.message)}</div>`;
  }
}

function renderClausesAccordion(existingClauses) {
  const accordion = document.getElementById('clausesAccordion');
  const clauseMap = new Map();
  existingClauses.forEach((c) => clauseMap.set(c.clause_type, c));

  accordion.innerHTML = STANDARD_CLAUSE_TYPES.map((std, index) => {
    const existing = clauseMap.get(std.type);
    const titleVal = existing ? existing.title : std.defaultTitle;
    const textVal = existing ? existing.text : '';
    const panelId = `collapseClause-${index}`;

    return `
      <div class="accordion-item">
        <button type="button" class="accordion-trigger" aria-expanded="${index === 0 ? 'true' : 'false'}" aria-controls="${panelId}">
          <span>${esc(std.label)}</span>
          <span class="accordion-chevron">&#9662;</span>
        </button>
        <div class="accordion-panel" id="${panelId}" ${index === 0 ? '' : 'hidden'} style="display:flex; flex-direction:column; gap:12px;">
          <div class="field">
            <label class="field-label" for="clause-title-${index}">Clause title</label>
            <input type="text" id="clause-title-${index}" class="input input-sm clause-title-input" data-type="${esc(std.type)}" value="${esc(titleVal)}">
          </div>
          <div class="field">
            <label class="field-label" for="clause-text-${index}">Standard clause text</label>
            <textarea id="clause-text-${index}" class="textarea clause-text-input" data-type="${esc(std.type)}" rows="4" placeholder="Enter standard clause language...">${esc(textVal)}</textarea>
          </div>
        </div>
      </div>
    `;
  }).join('');

  if (window.UI) window.UI.accordion.init(accordion);

  accordion.querySelectorAll('input, textarea').forEach((el) => {
    el.addEventListener('input', () => setDirty(true));
  });
}

function setupSaveTemplate() {
  const saveBtn = document.getElementById('saveTemplateBtn');
  const spinner = document.getElementById('saveSpinner');
  const saveBtnText = document.getElementById('saveBtnText');
  const reembedAlert = document.getElementById('reembedAlert');

  saveBtn.addEventListener('click', async () => {
    if (!selectedTemplateId) return;

    const clauses = [];
    STANDARD_CLAUSE_TYPES.forEach((std) => {
      const titleInput = document.querySelector(`.clause-title-input[data-type="${std.type}"]`);
      const textInput = document.querySelector(`.clause-text-input[data-type="${std.type}"]`);
      const title = titleInput ? titleInput.value.trim() : std.defaultTitle;
      const text = textInput ? textInput.value.trim() : '';
      if (text) {
        clauses.push({ clause_type: std.type, title: title || std.defaultTitle, text });
      }
    });

    saveBtn.disabled = true;
    spinner.classList.remove('hidden');
    saveBtnText.textContent = 'Saving...';
    reembedAlert.classList.remove('hidden');

    try {
      const updated = await api.put(`/templates/${selectedTemplateId}`, { clauses });
      const newVersion = updated.template ? updated.template.version : (updated.version || '2');
      showToast(`Playbook updated to v${newVersion}. Changes apply to new analyses.`, 'success');
      reembedAlert.classList.add('hidden');
      setDirty(false);
      await loadTemplates();
      await selectTemplate(selectedTemplateId);
    } catch (err) {
      showToast('Failed to save playbook: ' + err.message, 'error');
      reembedAlert.classList.add('hidden');
    } finally {
      saveBtn.disabled = false;
      spinner.classList.add('hidden');
      saveBtnText.textContent = 'Save changes';
    }
  });
}

function setupActivateTemplate() {
  const activateBtn = document.getElementById('activateBtn');
  activateBtn.addEventListener('click', async () => {
    if (!selectedTemplateId) return;
    try {
      await api.post(`/templates/${selectedTemplateId}/activate`);
      showToast('Playbook set as active.', 'success');
      await loadTemplates();
      await selectTemplate(selectedTemplateId);
    } catch (err) {
      showToast('Failed to activate playbook: ' + err.message, 'error');
    }
  });
}

function setupCreateTemplate() {
  const form = document.getElementById('createTemplateForm');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const nameInput = document.getElementById('newTemplateName');
    const descInput = document.getElementById('newTemplateDesc');
    const submitBtn = document.getElementById('createSubmitBtn');

    submitBtn.disabled = true;
    try {
      const res = await api.post('/templates', {
        name: nameInput.value.trim(),
        description: descInput.value.trim(),
      });
      const created = res.template || res;
      showToast(`Playbook "${created.name}" created.`, 'success');
      window.UI.modal.close('createTemplateModal');
      form.reset();
      await loadTemplates();
      selectTemplate(created.id);
    } catch (err) {
      showToast('Failed to create playbook: ' + err.message, 'error');
    } finally {
      submitBtn.disabled = false;
    }
  });
}

function setupVersionHistory() {
  const viewHistoryBtn = document.getElementById('viewHistoryBtn');
  const tbody = document.getElementById('versionHistoryBody');
  const previewBox = document.getElementById('snapshotPreviewBox');
  const previewCode = document.getElementById('snapshotPreviewCode');
  const closePreviewBtn = document.getElementById('closeSnapshotPreviewBtn');

  if (closePreviewBtn && previewBox) {
    closePreviewBtn.addEventListener('click', () => previewBox.classList.add('hidden'));
  }

  viewHistoryBtn.addEventListener('click', async () => {
    if (!selectedTemplateId) return;
    if (previewBox) previewBox.classList.add('hidden');
    window.UI.drawer.open('versionHistoryModal');
    tbody.innerHTML = '<tr><td colspan="4" class="text-muted">Loading versions...</td></tr>';

    try {
      const res = await api.get(`/templates/${selectedTemplateId}/versions`);
      const versions = Array.isArray(res) ? res : (res.versions || []);
      if (versions.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="text-muted">No prior snapshots recorded.</td></tr>';
        return;
      }

      tbody.innerHTML = versions
        .map(
          (v) => `
          <tr>
            <td class="mono">v${esc(v.version)}</td>
            <td class="text-muted text-xs">${new Date(v.changed_at).toLocaleString()}</td>
            <td class="table-num">${v.snapshot && v.snapshot.clauses ? v.snapshot.clauses.length : '—'}</td>
            <td class="table-actions">
              <button type="button" class="link view-snapshot-btn" data-json="${encodeURIComponent(JSON.stringify(v.snapshot, null, 2))}">Inspect</button>
            </td>
          </tr>`
        )
        .join('');

      tbody.querySelectorAll('.view-snapshot-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const raw = decodeURIComponent(btn.getAttribute('data-json'));
          if (previewCode && previewBox) {
            previewCode.textContent = raw;
            previewBox.classList.remove('hidden');
          }
        });
      });
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="4" class="sev-high-text">Failed to load versions: ${esc(err.message)}</td></tr>`;
    }
  });
}
