/**
 * Findings Panel Component (v2 minimalist)
 */
import { api } from './api.js';
import { showToast } from './toast.js';
import { signReview } from './reviewSigning.js';

const SOURCE_LABELS = {
  CONFIRMED_FINDING: 'Confirmed finding',
  SATISFACTORY_REVIEW: 'Satisfactory on reviewed points',
  OBSERVATION: 'Unscored observation',
  SOURCE_REVIEW_REQUIRED: 'Source review required',
  NOT_FOUND: 'Not found in extracted text',
  NOT_APPLICABLE: 'Not applicable to apparent scope',
};

function renderDiffHtml(original, replacement) {
  if (!original || !replacement) return '';
  const tokenize = (text) => text.match(/\s+|[\p{L}\p{N}\p{M}]+|[^\s]/gu) || [];
  const before = tokenize(original);
  const after = tokenize(replacement);
  if (before.length + after.length > 4000 || before.length * after.length > 500000) return '';
  const width = after.length + 1;
  const lcs = new Uint16Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      lcs[i * width + j] =
        before[i] === after[j]
          ? 1 + lcs[(i + 1) * width + j + 1]
          : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  const chunks = [];
  function append(kind, token) {
    if (chunks.at(-1)?.kind === kind) chunks.at(-1).text += token;
    else chunks.push({ kind, text: token });
  }
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      append('same', before[i++]);
      j++;
    } else if (i < before.length && (j === after.length || lcs[(i + 1) * width + j] >= lcs[i * width + j + 1])) {
      append('del', before[i++]);
    } else {
      append('ins', after[j++]);
    }
  }
  return chunks
    .map(({ kind, text }) =>
      kind === 'same'
        ? escapeHtml(text)
        : `<${kind} class="redline-${kind === 'del' ? 'del' : 'add'}"><span class="sr-only">${
            kind === 'del' ? 'Deleted: ' : 'Inserted: '
          }</span>${escapeHtml(text)}</${kind}>`
    )
    .join('');
}

export class FindingsPanel {
  constructor(containerId, options = {}) {
    this.container = document.getElementById(containerId);
    if (!this.container) {
      throw new Error(`Findings container #${containerId} not found`);
    }

    this.contract = options.contract || null;
    this.findings = options.findings || [];
    this.onSelectFinding = options.onSelectFinding || null;
    this.onStatusChange = options.onStatusChange || null;
    this.onSubmitted = options.onSubmitted || null;
    this.canSubmit = options.canSubmit === true;

    this.activeRiskFilter = 'ALL';
    this.activeClauseFilter = 'ALL';
    this.expandedIds = new Set();
  }

  setData(contract, findings) {
    this.contract = contract;
    this.findings = findings || [];
    if (this.expandedIds.size === 0 && this.findings.length > 0) {
      this.expandedIds.add(this.findings[0].id);
    }
    this.render();
  }

  isEditable() {
    return ['analyzed', 'in_review'].includes(this.contract?.status) && typeof this.contract.review_revision === 'string';
  }

  render() {
    if (!this.container) return;

    const score = this.contract ? this.contract.overall_risk_score : null;
    const context = this.contract?.analysis_context;
    let scoreBand = score == null ? (context?.score_state === 'no_supported_risks' ? 'No scored risks' : 'Not scored') : 'Low risk';
    let dotClass = 'dot-low';

    if (score != null && score >= 67) {
      scoreBand = 'High risk';
      dotClass = 'dot-high';
    } else if (score != null && score >= 34) {
      scoreBand = 'Medium risk';
      dotClass = 'dot-med';
    }

    const highCount = this.findings.filter((f) => f.risk_level === 'HIGH').length;
    const medCount = this.findings.filter((f) => f.risk_level === 'MEDIUM').length;
    const lowCount = this.findings.filter((f) => f.risk_level === 'LOW').length;

    const satisfactory = this.findings.filter((f) => f.analysis_evidence?.status === 'SATISFACTORY_REVIEW').length;
    const notes = this.findings.filter((f) => f.analysis_evidence?.status === 'OBSERVATION').length;
    const coverageCount = this.findings.filter((f) => f.analysis_evidence && !f.risk_level).length - satisfactory - notes;
    const jurisdiction = context?.contract_law
      ? `Contract law: ${context.contract_law}${context.contract_forum ? ` · Courts: ${context.contract_forum}` : ''}. ` +
        (context.benchmark_law ? `Playbook law: ${context.benchmark_law}.` : 'Playbook governing law not established.')
      : '';
    const clauseTypes = Array.from(new Set(this.findings.map((f) => f.clause_type))).filter(Boolean);

    this.container.innerHTML = `
      <div class="ws-findings-header">
        <div style="display:flex; align-items:flex-start; justify-content:space-between; gap:16px; margin-bottom:12px;">
          <div>
            <div style="display:flex; align-items:baseline; gap:10px;">
              <span style="font-size:32px; font-weight:600; line-height:1; font-variant-numeric:tabular-nums;">${score !== null && score !== undefined ? score : '—'}</span>
              <span class="status-text text-sm"><span class="dot ${dotClass}" aria-hidden="true"></span>${escapeHtml(scoreBand)}</span>
            </div>
            <div class="text-xs text-muted" style="margin-top:6px;">
              ${highCount + medCount + lowCount} findings${satisfactory ? ` · ${satisfactory} satisfactory` : ''}${notes ? ` · ${notes} observations` : ''}${coverageCount ? ` · ${coverageCount} coverage` : ''}
            </div>
          </div>
          ${context?.provider === 'mock' ? '<span class="text-xs text-muted">Demo data</span>' : ''}
        </div>

        ${context?.score_calculation ? `<details class="text-xs text-muted" style="margin-bottom:10px;"><summary style="cursor:pointer;">How this was scored</summary><p style="margin-top:6px;">Only the strongest confirmed finding per risk category counts (High 45, Medium 6, Low 2), capped at 100.</p>${context.score_calculation.contributions.length ? `<ul style="margin-top:4px; padding-left:16px; list-style:disc;">${context.score_calculation.contributions.map((item) => `<li>${escapeHtml(formatClauseTitle(item.category))} · ${escapeHtml(item.severity)} · ${escapeHtml(item.points)} pts</li>`).join('')}</ul>` : ''}</details>` : ''}
        ${context?.benchmark_scope === 'profile_review_required' ? '<p class="text-xs sev-med-text" style="margin-bottom:8px;">Confirm the playbook suits this agreement. Suggested clauses are withheld.</p>' : ''}
        ${context?.playbook && context.jurisdiction_status === 'not_established' ? '<p class="text-xs sev-med-text" style="margin-bottom:8px;">Contract jurisdiction could not be compared to this playbook. Suggested clauses are withheld.</p>' : ''}
        ${context?.score_state === 'no_supported_risks' ? '<p class="text-xs text-muted" style="margin-bottom:8px;">Screening found safeguards and no supported risks to score.</p>' : ''}
        ${context?.score_state === 'insufficient_coverage' ? '<p class="text-xs text-muted" style="margin-bottom:8px;">Insufficient clause evidence to assign a score.</p>' : ''}
        ${jurisdiction ? `<p class="text-xs text-muted" style="margin-bottom:8px;">${escapeHtml(jurisdiction)}</p>` : ''}

        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
          <div class="segmented">
            <button type="button" class="segmented-btn risk-filter-btn ${this.activeRiskFilter === 'ALL' ? 'is-active' : ''}" data-risk="ALL">All (${this.findings.length})</button>
            <button type="button" class="segmented-btn risk-filter-btn ${this.activeRiskFilter === 'HIGH' ? 'is-active' : ''}" data-risk="HIGH">High (${highCount})</button>
            <button type="button" class="segmented-btn risk-filter-btn ${this.activeRiskFilter === 'MEDIUM' ? 'is-active' : ''}" data-risk="MEDIUM">Med (${medCount})</button>
            <button type="button" class="segmented-btn risk-filter-btn ${this.activeRiskFilter === 'LOW' ? 'is-active' : ''}" data-risk="LOW">Low (${lowCount})</button>
          </div>
          <label for="clauseTypeSelect" class="sr-only">Filter by category</label>
          <select id="clauseTypeSelect" class="select select-sm" style="width:auto; max-width:200px;">
            <option value="ALL">All categories (${clauseTypes.length})</option>
            ${clauseTypes.map((c) => `<option value="${escapeHtml(c)}" ${this.activeClauseFilter === c ? 'selected' : ''}>${escapeHtml(formatClauseTitle(c))}</option>`).join('')}
          </select>
        </div>
      </div>

      <div id="findingsList" class="ws-findings-scroll">
        ${this.renderFindingsList()}
      </div>

      <div class="ws-findings-footer">
        <span class="text-xs text-muted">Status: <strong style="color:var(--text);">${escapeHtml(formatClauseTitle(this.contract ? this.contract.status : 'analyzed'))}</strong></span>
        <div style="display:flex; align-items:center; gap:8px;">
          ${this.renderWorkflowButton()}
        </div>
      </div>
    `;

    this.attachEventListeners();
  }

  renderFindingsList() {
    let filtered = this.findings;

    if (this.activeRiskFilter !== 'ALL') {
      filtered = filtered.filter((f) => f.risk_level === this.activeRiskFilter);
    }

    if (this.activeClauseFilter !== 'ALL') {
      filtered = filtered.filter((f) => f.clause_type === this.activeClauseFilter);
    }

    if (filtered.length === 0) {
      return '<div class="empty-state">No findings match the selected filter.</div>';
    }

    return filtered
      .map((finding) => {
        const dotClass =
          finding.risk_level === 'HIGH' ? 'dot-high' : finding.risk_level === 'MEDIUM' ? 'dot-med' : 'dot-low';
        const evidence = finding.analysis_evidence;
        const segments = evidence?.source_segments || [{ page: finding.page, text: finding.text_span }];
        const pages =
          segments.length > 1
            ? `Pages ${segments.map((s) => escapeHtml(s.page)).join(', ')}`
            : `Page ${escapeHtml(finding.page || '—')}`;
        const hasQuote = Boolean(finding.text_span && finding.page);
        const allowRewrite = !evidence || evidence.status === 'CONFIRMED_FINDING';
        const manual = typeof finding.associate_replacement === 'string';
        const replacement = finding.associate_replacement ?? finding.suggested_rewrite;
        const diffMarkup = renderDiffHtml(segments.map((s) => s.text).join('\n\n'), replacement);
        const isExpanded = this.expandedIds.has(finding.id);

        const statusLabel =
          finding.status === 'accepted' ? 'Accepted' : finding.status === 'dismissed' ? 'Dismissed' : 'Open';
        const statusDot =
          finding.status === 'accepted' ? 'dot-ok' : finding.status === 'dismissed' ? '' : 'dot-warn';

        return `
          <div class="finding-card" id="finding-card-${escapeHtml(finding.id)}" data-id="${escapeHtml(finding.id)}" data-page="${escapeHtml(finding.page)}" style="border-bottom:1px solid var(--border); padding-block:12px;">
            <button type="button" class="finding-toggle-btn" data-id="${escapeHtml(finding.id)}" aria-expanded="${isExpanded ? 'true' : 'false'}" style="width:100%; display:flex; align-items:center; justify-content:space-between; gap:12px; text-align:left;">
              <span style="display:flex; align-items:center; gap:8px; min-width:0;">
                <span class="dot ${dotClass}" aria-hidden="true"></span>
                <span style="font-weight:500; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(formatClauseTitle(finding.clause_type))}</span>
                <span class="text-xs text-muted" style="white-space:nowrap;">${evidence?.clause_number ? `Clause ${escapeHtml(evidence.clause_number)} · ` : ''}${pages}</span>
              </span>
              <span class="status-text text-xs text-muted" style="flex-shrink:0;">
                ${evidence?.status !== 'SATISFACTORY_REVIEW' ? `<span class="dot ${statusDot}" aria-hidden="true"></span>${statusLabel}` : 'Satisfactory'}
              </span>
            </button>

            <div class="finding-body" ${isExpanded ? '' : 'hidden'} style="margin-top:12px; padding-left:16px; display:flex; flex-direction:column; gap:12px;">
              ${hasQuote ? `
                <div>
                  <div class="text-xs text-muted" style="margin-bottom:4px;">Original quote</div>
                  <blockquote style="margin:0; padding-left:12px; border-left:2px solid var(--border-strong); color:var(--text-muted); font-size:13px; white-space:pre-wrap;">${segments.map((s) => escapeHtml(s.text)).join('\n\n')}</blockquote>
                </div>
              ` : ''}

              <div>
                <div class="text-xs text-muted" style="margin-bottom:4px;">Why it matters</div>
                <p class="text-sm">${escapeHtml(finding.reason || '')}</p>
              </div>

              ${allowRewrite ? `
                <div style="border:1px solid var(--border); border-radius:var(--radius-sm); padding:12px; background:var(--surface);">
                  <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px;">
                    <span class="text-xs text-muted">${manual ? 'Edited replacement' : 'Proposed redline'}</span>
                    <div style="display:flex; align-items:center; gap:8px;">
                      ${replacement ? `<button type="button" class="btn btn-ghost btn-sm copy-rewrite-btn" data-rewrite="${encodeURIComponent(replacement)}">Copy</button>` : ''}
                      ${this.canSubmit && this.isEditable() ? `<button type="button" class="btn btn-ghost btn-sm edit-clause-btn" data-id="${escapeHtml(finding.id)}">Edit tone</button>` : ''}
                    </div>
                  </div>
                  ${replacement && diffMarkup ? `<div class="text-xs mono" style="white-space:pre-wrap; overflow-wrap:anywhere; line-height:1.6; margin-bottom:8px;">${diffMarkup}</div>` : ''}
                  <div id="rewrite-text-${escapeHtml(finding.id)}" class="text-sm" style="white-space:pre-wrap; overflow-wrap:anywhere;">${escapeHtml(replacement || evidence?.negotiation_guidance || 'No replacement recorded.')}</div>

                  <div class="${this.isEditable() && (!evidence || (finding.template_clause_id && evidence.method !== 'structured_playbook')) ? '' : 'hidden'}" style="display:flex; align-items:center; gap:8px; margin-top:10px; padding-top:8px; border-top:1px solid var(--border);">
                    <label for="tone-${escapeHtml(finding.id)}" class="text-xs text-muted">Tone</label>
                    <select class="select select-sm tone-select" style="width:auto;" id="tone-${escapeHtml(finding.id)}">
                      <option value="neutral" selected>Neutral</option>
                      <option value="firm">Firm</option>
                    </select>
                    <button type="button" class="btn btn-secondary btn-sm regenerate-btn" data-id="${escapeHtml(finding.id)}">Regenerate</button>
                  </div>
                </div>
              ` : ''}

              <details class="text-xs text-muted">
                <summary style="cursor:pointer;">Details</summary>
                <div style="margin-top:6px; display:flex; flex-direction:column; gap:2px;">
                  ${finding.template_clause_title ? `<div>Playbook clause: ${escapeHtml(finding.template_clause_title)}</div>` : ''}
                  ${evidence ? `<div>Source: ${escapeHtml(SOURCE_LABELS[evidence.status] || evidence.status)} · ${escapeHtml(formatClauseTitle(evidence.method))}</div>` : ''}
                  ${finding.verified && hasQuote ? '<div>Quote match: Verified in text</div>' : ''}
                </div>
              </details>

              <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
                <div class="${this.isEditable() && evidence?.status !== 'SATISFACTORY_REVIEW' ? '' : 'hidden'}" style="display:flex; gap:8px;">
                  <button type="button" class="btn btn-secondary btn-sm status-btn" data-id="${escapeHtml(finding.id)}" data-status="accepted" ${finding.status === 'accepted' ? 'disabled' : ''}>Accept</button>
                  <button type="button" class="btn btn-ghost btn-sm status-btn" data-id="${escapeHtml(finding.id)}" data-status="dismissed" ${finding.status === 'dismissed' ? 'disabled' : ''}>Dismiss</button>
                </div>
                <button type="button" class="btn btn-ghost btn-sm toggle-comments-btn" data-id="${escapeHtml(finding.id)}">
                  Comments (<span id="comment-count-${escapeHtml(finding.id)}">${(finding.comments || []).length}</span>)
                </button>
              </div>

              <div class="comments-section hidden" id="comments-section-${escapeHtml(finding.id)}" style="padding-top:8px; border-top:1px solid var(--border);">
                <div class="comments-list text-xs" id="comments-list-${escapeHtml(finding.id)}" style="margin-bottom:8px;">Loading comments...</div>
                <div class="${this.isEditable() ? '' : 'hidden'}" style="display:flex; gap:8px;">
                  <input type="text" class="input input-sm comment-input" id="comment-input-${escapeHtml(finding.id)}" placeholder="Add a comment...">
                  <button type="button" class="btn btn-secondary btn-sm add-comment-btn" data-id="${escapeHtml(finding.id)}">Post</button>
                </div>
              </div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  renderWorkflowButton() {
    if (!this.contract) return '';
    const status = this.contract.status;
    const evidenceButton = this.contract.submission_snapshot?.id
      ? '<button type="button" id="exportEvidenceBtn" class="btn btn-secondary btn-sm">Evidence</button>'
      : '';

    if (this.canSubmit && this.isEditable()) {
      return '<button type="button" id="submitApprovalBtn" class="btn btn-primary btn-sm">Sign and submit to partner</button>';
    }
    if (status === 'escalated') {
      return `<span class="status-text text-xs"><span class="dot dot-warn"></span>Pending partner decision</span>${evidenceButton}`;
    }
    if (status === 'approved') {
      return `<span class="status-text text-xs"><span class="dot dot-ok"></span>Approved</span>${evidenceButton}`;
    }
    if (status === 'rejected') {
      return `<span class="status-text text-xs"><span class="dot dot-down"></span>Rejected</span>${evidenceButton}`;
    }
    return '';
  }

  openClauseEditor(finding) {
    if (!finding || !this.canSubmit || !this.isEditable()) return;
    const revision = this.contract.review_revision;
    const dialog = document.createElement('dialog');
    dialog.className = 'cl-dialog';
    dialog.setAttribute('aria-labelledby', 'edit-clause-title');
    dialog.innerHTML = `
      <form style="padding:24px; display:flex; flex-direction:column; gap:16px;">
        <h2 id="edit-clause-title" class="h2">Edit clause</h2>
        <div class="field">
          <label for="clause-edit-replacement" class="field-label">Replacement clause</label>
          <textarea id="clause-edit-replacement" class="textarea" rows="7" maxlength="16000" required></textarea>
        </div>
        <p class="field-error" role="alert" hidden></p>
        <div style="display:flex; justify-content:flex-end; gap:8px;">
          <button type="button" class="btn btn-secondary" data-cancel>Cancel</button>
          <button type="submit" class="btn btn-primary">Save</button>
        </div>
      </form>`;
    const text = dialog.querySelector('textarea');
    const save = dialog.querySelector('[type="submit"]');
    const cancel = dialog.querySelector('[data-cancel]');
    const message = dialog.querySelector('[role="alert"]');
    text.value = finding.associate_replacement ?? finding.suggested_rewrite ?? '';
    cancel.addEventListener('click', () => dialog.close());
    dialog.addEventListener('cancel', (event) => {
      if (save.disabled) event.preventDefault();
    });
    dialog.addEventListener(
      'close',
      () => {
        dialog.remove();
        this.container.querySelector(`.edit-clause-btn[data-id="${finding.id}"]`)?.focus();
      },
      { once: true }
    );
    dialog.querySelector('form').addEventListener('submit', async (event) => {
      event.preventDefault();
      if (save.disabled) return;
      if (!text.value.trim() || new TextEncoder().encode(text.value).length > 16000) {
        message.textContent = 'Enter a non-empty replacement clause of at most 16,000 bytes.';
        message.hidden = false;
        return;
      }
      save.disabled = cancel.disabled = text.disabled = true;
      message.hidden = true;
      try {
        const { finding_id, review_revision, ...edit } = await api.patch(`/findings/${finding.id}/rewrite`, {
          replacement_text: text.value,
          review_revision: revision,
        });
        if (finding_id !== finding.id) throw new Error('Saved clause did not match this finding. Refresh the page.');
        Object.assign(finding, edit);
        this.contract.review_revision = review_revision;
        this.render();
        dialog.close();
        showToast('Replacement clause saved.', 'success');
      } catch (error) {
        message.textContent = error.message;
        message.hidden = false;
      } finally {
        save.disabled = cancel.disabled = text.disabled = false;
      }
    });
    document.body.append(dialog);
    dialog.showModal();
    text.focus();
  }

  attachEventListeners() {
    this.container.querySelectorAll('.risk-filter-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeRiskFilter = btn.getAttribute('data-risk');
        this.render();
      });
    });

    const clauseSelect = this.container.querySelector('#clauseTypeSelect');
    if (clauseSelect) {
      clauseSelect.addEventListener('change', (e) => {
        this.activeClauseFilter = e.target.value;
        this.render();
      });
    }

    this.container.querySelectorAll('.finding-toggle-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-id');
        const card = document.getElementById(`finding-card-${id}`);
        const body = card?.querySelector('.finding-body');
        const isOpen = this.expandedIds.has(id);
        if (isOpen) {
          this.expandedIds.delete(id);
          btn.setAttribute('aria-expanded', 'false');
          if (body) body.hidden = true;
        } else {
          this.expandedIds.add(id);
          btn.setAttribute('aria-expanded', 'true');
          if (body) body.hidden = false;
          const page = parseInt(card?.getAttribute('data-page'), 10);
          if (page > 0 && this.onSelectFinding) this.onSelectFinding(id, page);
        }
      });
    });

    this.container.querySelectorAll('.copy-rewrite-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const text = decodeURIComponent(btn.getAttribute('data-rewrite'));
        navigator.clipboard.writeText(text);
        showToast('Copied to clipboard.', 'success');
      });
    });

    this.container.querySelectorAll('.edit-clause-btn').forEach((button) => {
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        this.openClauseEditor(this.findings.find((finding) => finding.id === button.dataset.id));
      });
    });

    this.container.querySelectorAll('.regenerate-btn').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const findingId = btn.getAttribute('data-id');
        const toneSelect = document.getElementById(`tone-${findingId}`);
        const tone = toneSelect ? toneSelect.value : 'neutral';

        btn.disabled = true;
        btn.textContent = 'Rewriting...';
        try {
          const res = await api.post(`/findings/${findingId}/rewrite`, {
            tone,
            review_revision: this.contract.review_revision,
          });
          this.contract.review_revision = res.review_revision;
          const finding = this.findings.find((item) => item.id === findingId);
          if (finding) {
            finding.suggested_rewrite = res.suggested_rewrite;
            finding.original_suggested_rewrite = res.original_suggested_rewrite;
          }
          this.render();
          showToast(`Updated with ${tone} tone.`, 'success');
        } catch (err) {
          showToast('Failed to regenerate: ' + err.message, 'error');
        } finally {
          btn.disabled = false;
          btn.textContent = 'Regenerate';
        }
      });
    });

    this.container.querySelectorAll('.status-btn').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const findingId = btn.getAttribute('data-id');
        const newStatus = btn.getAttribute('data-status');
        try {
          const res = await api.patch(`/findings/${findingId}`, {
            status: newStatus,
            review_revision: this.contract.review_revision,
          });
          this.contract.review_revision = res.review_revision;
          showToast(`Marked as ${newStatus}.`, 'success');
          const f = this.findings.find((x) => x.id === findingId);
          if (f) f.status = newStatus;
          this.render();
          if (this.onStatusChange) this.onStatusChange(findingId, newStatus);
        } catch (err) {
          showToast('Failed to update status: ' + err.message, 'error');
        }
      });
    });

    this.container.querySelectorAll('.toggle-comments-btn').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const findingId = btn.getAttribute('data-id');
        const section = document.getElementById(`comments-section-${findingId}`);
        if (!section) return;
        if (section.classList.contains('hidden')) {
          section.classList.remove('hidden');
          await this.loadComments(findingId);
        } else {
          section.classList.add('hidden');
        }
      });
    });

    this.container.querySelectorAll('.add-comment-btn').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const findingId = btn.getAttribute('data-id');
        const input = document.getElementById(`comment-input-${findingId}`);
        const body = input.value.trim();
        if (!body) return;
        btn.disabled = true;
        try {
          const res = await api.post(`/findings/${findingId}/comments`, {
            body,
            review_revision: this.contract.review_revision,
          });
          this.contract.review_revision = res.review_revision;
          input.value = '';
          await this.loadComments(findingId);
          showToast('Comment added.', 'success');
        } catch (err) {
          showToast('Failed to post comment: ' + err.message, 'error');
        } finally {
          btn.disabled = false;
        }
      });
    });

    const submitBtn = this.container.querySelector('#submitApprovalBtn');
    if (submitBtn) {
      submitBtn.addEventListener('click', async () => {
        submitBtn.disabled = true;
        try {
          const res = await signReview(this.contract);
          if (!res) return;
          showToast('Signed review submitted to partner.', 'success');
          Object.assign(this.contract, res.contract);
          this.onSubmitted?.();
          this.render();
        } catch (err) {
          showToast('Failed to submit: ' + err.message, 'error');
        } finally {
          submitBtn.disabled = false;
        }
      });
    }

    const evidenceBtn = this.container.querySelector('#exportEvidenceBtn');
    evidenceBtn?.addEventListener('click', async () => {
      const snapshot = this.contract.submission_snapshot?.id;
      if (!snapshot) return;
      evidenceBtn.disabled = true;
      try {
        const blob = await api.getBlob(`/contracts/${this.contract.id}/evidence/${snapshot}/export`);
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `Clausify-Evidence-${snapshot}.tar`;
        document.body.append(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      } catch (error) {
        showToast('Evidence download failed: ' + error.message, 'error');
      } finally {
        evidenceBtn.disabled = false;
      }
    });
  }

  async loadComments(findingId) {
    const listEl = document.getElementById(`comments-list-${findingId}`);
    const countEl = document.getElementById(`comment-count-${findingId}`);
    if (!listEl) return;

    try {
      const res = this.contract?.submission_snapshot
        ? (this.findings.find((finding) => finding.id === findingId)?.comments || [])
        : await api.get(`/findings/${findingId}/comments`);
      const comments = Array.isArray(res) ? res : (res.comments || []);
      if (countEl) countEl.textContent = comments.length;

      if (comments.length === 0) {
        listEl.innerHTML = '<span class="text-muted">No comments yet.</span>';
        return;
      }

      listEl.innerHTML = comments
        .map(
          (c) => `
          <div style="padding:8px; margin-bottom:6px; border:1px solid var(--border); border-radius:var(--radius-sm); background:var(--surface);">
            <div style="display:flex; justify-content:space-between; margin-bottom:2px;">
              <span style="font-weight:500;">${escapeHtml(c.user_name || 'User')}</span>
              <span class="text-muted">${new Date(c.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            </div>
            <div>${escapeHtml(c.body)}</div>
          </div>`
        )
        .join('');
    } catch (err) {
      listEl.textContent = `Failed to load comments: ${err.message}`;
    }
  }

  focusFinding(findingId) {
    this.expandedIds.add(findingId);
    const card = document.getElementById(`finding-card-${findingId}`);
    if (card) {
      const btn = card.querySelector('.finding-toggle-btn');
      const body = card.querySelector('.finding-body');
      if (btn) btn.setAttribute('aria-expanded', 'true');
      if (body) body.hidden = false;
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }
}

function formatClauseTitle(type) {
  if (!type) return 'General Clause';
  return type
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export default FindingsPanel;
