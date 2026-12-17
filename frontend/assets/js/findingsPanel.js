/**
 * Findings Panel Component - Claymorphism Redesign
 * Displays overall risk score gauge, tactile filter chips,
 * detailed findings cards, verbatim quotes, suggested rewrites, rewrite regeneration,
 * status transitions, and comment threads.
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
  const tokenize = text => text.match(/\s+|[\p{L}\p{N}\p{M}]+|[^\s]/gu) || [];
  const before = tokenize(original);
  const after = tokenize(replacement);
  if (before.length + after.length > 4000 || before.length * after.length > 500000) return '';
  const width = after.length + 1;
  const lcs = new Uint16Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      lcs[i * width + j] = before[i] === after[j] ? 1 + lcs[(i + 1) * width + j + 1]
        : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }
  let i = 0, j = 0;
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
  return chunks.map(({ kind, text }) => kind === 'same' ? escapeHtml(text)
    : '<' + kind + ' class="redline-' + (kind === 'del' ? 'del' : 'add') + '"><span class="visually-hidden">' +
      (kind === 'del' ? 'Deleted: ' : 'Inserted: ') + '</span>' + escapeHtml(text) + '</' + kind + '>').join('');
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
  }

  setData(contract, findings) {
    this.contract = contract;
    this.findings = findings || [];
    this.render();
  }

  isEditable() {
    return ['analyzed', 'in_review'].includes(this.contract?.status) && typeof this.contract.review_revision === 'string';
  }

  render() {
    if (!this.container) return;

    const score = this.contract ? this.contract.overall_risk_score : 0;
    const context = this.contract?.analysis_context;
    let scoreBand = score == null ? (context?.score_state === 'no_supported_risks' ? 'NO SCORED RISKS' : 'NOT SCORED') : 'LOW RISK';
    let scoreClass = 'score-low';
    let bandClass = 'badge-risk-low';

    if (score >= 67) {
      scoreBand = 'HIGH RISK';
      scoreClass = 'score-high';
      bandClass = 'badge-risk-high';
    } else if (score >= 34) {
      scoreBand = 'MEDIUM RISK';
      scoreClass = 'score-medium';
      bandClass = 'badge-risk-medium';
    }

    // Counts
    const highCount = this.findings.filter((f) => f.risk_level === 'HIGH').length;
    const medCount = this.findings.filter((f) => f.risk_level === 'MEDIUM').length;
    const lowCount = this.findings.filter((f) => f.risk_level === 'LOW').length;

    const satisfactory = this.findings.filter(f => f.analysis_evidence?.status === 'SATISFACTORY_REVIEW').length;
    const notes = this.findings.filter(f => f.analysis_evidence?.status === 'OBSERVATION').length;
    const coverageCount = this.findings.filter(f => f.analysis_evidence && !f.risk_level).length - satisfactory - notes;
    const jurisdiction = context?.contract_law
      ? `Contract law: ${context.contract_law}${context.contract_forum ? ` · Courts: ${context.contract_forum}` : ''}. ` +
        (context.benchmark_law ? `Benchmark law: ${context.benchmark_law}.` : 'Benchmark governing law is not established.') : '';
    // Unique clauses
    const clauseTypes = Array.from(new Set(this.findings.map((f) => f.clause_type))).filter(Boolean);

    this.container.innerHTML = `
      <div class="findings-panel-header p-3 sticky-top" style="z-index: 10;">
        <!-- Score & Band Widget -->
        <div class="d-flex align-items-center justify-content-between mb-3">
          <div>
            <h5 class="fw-bold text-dark mb-0">Risk Findings</h5>
            <span class="text-muted small">${highCount + medCount + lowCount} scored findings${satisfactory ? ` · ${satisfactory} satisfactory checks` : ''}${notes ? ` · ${notes} unscored ${notes === 1 ? 'observation' : 'observations'}` : ''}${coverageCount ? ` · ${coverageCount} coverage or verification items` : ''}</span>
          </div>
          <div class="d-flex align-items-center gap-3">
            <div class="score-circle ${scoreClass} shadow-sm" style="width: 54px; height: 54px; font-size: 1.35rem;">
              ${score !== null ? score : '--'}
            </div>
            <div>
              <span class="badge ${bandClass} text-uppercase px-2 py-1 mb-1 d-inline-block">${scoreBand}</span>
              ${score != null ? '<div class="small text-muted fw-semibold" style="font-size: 0.7rem;">/ 100 Risk Score</div>' : ''}
            </div>
          </div>
        </div>
        ${context?.provider === 'mock' ? '<p class="small mb-1">Mock analysis · deterministic demonstration</p>' : ''}
        ${context?.playbook ? `<p class="small mb-1">Playbook: ${escapeHtml(context.playbook.name)} — v${escapeHtml(context.playbook.version)}</p>` : ''}
        ${context?.score_calculation ? `<details class="small mb-2"><summary>How this score was calculated</summary><p class="mb-1">Only the strongest confirmed finding per risk category counts. HIGH 45, MEDIUM 6, LOW 2; points are added and limited to 100. Safeguards and observations add no points.</p>${context.score_calculation.contributions.length ? `<p class="mb-1">Raw total: ${escapeHtml(context.score_calculation.raw_points)} points${context.score_calculation.capped ? '; score capped at 100' : ''}.</p><ul>${context.score_calculation.contributions.map(item => `<li>${escapeHtml(formatClauseTitle(item.category))} · ${escapeHtml(item.severity)} · ${escapeHtml(item.points)} points</li>`).join('')}</ul>` : '<p class="mb-1">No confirmed risk contributions. No numerical score is assigned.</p>'}</details>` : ''}
        ${context?.benchmark_scope === 'profile_review_required' ? '<p class="small text-warning-emphasis mb-2">Confirm the playbook suits this agreement. Its document profile was not established by the extracted title. Suggested clauses are withheld.</p>' : ''}
        ${context?.playbook && context.jurisdiction_status === 'not_established' ? '<p class="small text-warning-emphasis mb-2">The contract jurisdiction could not be compared to this playbook. Suggested clauses are withheld.</p>' : ''}
        ${context?.score_state === 'no_supported_risks' ? '<p class="small mb-2">The screening found specific safeguards and no supported risks to score. The checks do not establish overall risk or compliance.</p>' : ''}
        ${context?.score_state === 'insufficient_coverage' ? '<p class="small mb-2">The screening did not establish enough clause evidence to assign a score.</p>' : ''}
        ${context?.benchmark_scope === 'limited_support_coverage' ? '<p class="small text-warning-emphasis mb-2">The selected benchmark has limited coverage for software support. Check for a more relevant playbook.</p>' : ''}
        ${jurisdiction ? `<p class="small mb-2 ${context.jurisdiction_status !== 'match' ? 'text-warning-emphasis' : ''}">${escapeHtml(jurisdiction)}${context.jurisdiction_status === 'mismatch' ? ' Confirm benchmark compatibility.' : ''}</p>` : ''}

        <!-- Filter Pills -->
        <div class="clay-filter-pills mb-2">
          <button class="clay-pill-btn risk-filter-btn ${this.activeRiskFilter === 'ALL' ? 'active' : ''}" data-risk="ALL">
            All (${this.findings.length})
          </button>
          <button class="clay-pill-btn risk-filter-btn ${this.activeRiskFilter === 'HIGH' ? 'active' : ''}" data-risk="HIGH">
            High (${highCount})
          </button>
          <button class="clay-pill-btn risk-filter-btn ${this.activeRiskFilter === 'MEDIUM' ? 'active' : ''}" data-risk="MEDIUM">
            Med (${medCount})
          </button>
          <button class="clay-pill-btn risk-filter-btn ${this.activeRiskFilter === 'LOW' ? 'active' : ''}" data-risk="LOW">
            Low (${lowCount})
          </button>
        </div>

        <!-- Clause Filter Dropdown -->
        <div>
          <select id="clauseTypeSelect" class="form-select form-select-sm">
            <option value="ALL">All Categories (${clauseTypes.length})</option>
            ${clauseTypes.map((c) => `<option value="${c}" ${this.activeClauseFilter === c ? 'selected' : ''}>${formatClauseTitle(c)}</option>`).join('')}
          </select>
        </div>
      </div>

      <!-- Findings List Body -->
      <div id="findingsList" class="p-3 flex-grow-1" style="overflow-y: auto;">
        ${this.renderFindingsList()}
      </div>

      <!-- Footer Workflow Action -->
      <div class="findings-panel-footer p-3 sticky-bottom">
        <div class="d-flex justify-content-between align-items-center gap-3">
          <div class="small text-muted">
            Status: <span class="fw-bold text-dark text-uppercase">${this.contract ? this.contract.status : 'analyzed'}</span>
          </div>
          <div class="flex-grow-1 text-end">
            ${this.renderWorkflowButton()}
          </div>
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
      return `
        <div class="text-center py-5 text-muted">
          <div class="p-3 bg-light rounded-circle d-inline-block mb-3">
            <i class="bi bi-shield-check display-6 text-success"></i>
          </div>
          <h6 class="fw-bold text-dark">No findings in this category</h6>
          <p class="small text-muted mb-0">No risk issues detected matching the selected filter.</p>
        </div>
      `;
    }

    return filtered
      .map((finding) => {
        const riskClass =
          finding.risk_level === 'HIGH'
            ? 'badge-risk-high'
            : finding.risk_level === 'MEDIUM'
            ? 'badge-risk-medium'
            : 'badge-risk-low';

        const riskBoxClass =
          finding.risk_level === 'HIGH'
            ? 'high'
            : finding.risk_level === 'MEDIUM'
            ? 'medium'
            : 'low';

        const statusClass =
          finding.status === 'accepted'
            ? 'clay-badge-approved'
            : finding.status === 'dismissed'
            ? 'clay-badge-rejected'
            : 'clay-badge-processing';

        const evidence = finding.analysis_evidence;
        const segments = evidence?.source_segments || [{ page: finding.page, text: finding.text_span }];
        const pages = segments.length > 1 ? `Pages ${segments.map(segment => escapeHtml(segment.page)).join(', ')}` : `Page ${escapeHtml(finding.page)}`;
        const hasQuote = Boolean(finding.text_span && finding.page);
        const allowRewrite = !evidence || evidence.status === 'CONFIRMED_FINDING';
        const manual = typeof finding.associate_replacement === 'string';
        const replacement = finding.associate_replacement ?? finding.suggested_rewrite;
        const diffMarkup = renderDiffHtml(segments.map(segment => segment.text).join('\n\n'), replacement);
        const proposalKind = manual ? 'Associate proposal' : ({ contractual_replacement: 'Contractual proposal', draft_requires_values: 'Draft — agree bracketed values', guidance_only: 'Negotiation guidance only', none: 'No supported replacement' })[evidence?.proposal_kind];
        const originalSuggestion = finding.original_suggested_rewrite;

        return `
          <div class="clay-finding-card p-3 finding-card" id="finding-card-${finding.id}" data-id="${finding.id}" data-page="${finding.page}">
            <!-- Header -->
            <div class="d-flex justify-content-between align-items-start mb-2">
              <div>
                <h6 class="fw-bold text-dark mb-1">${formatClauseTitle(finding.clause_type)}</h6>
                <div class="d-flex align-items-center gap-1 flex-wrap">
                  ${finding.risk_level ? `<span class="badge ${riskClass}">${finding.risk_level} RISK</span>` : ''}
                  ${evidence ? `<span class="badge bg-light text-secondary border">${escapeHtml(SOURCE_LABELS[evidence.status])}</span>` : ''}
                  ${hasQuote ? `<span class="badge bg-light text-secondary border">${evidence?.clause_number ? `Clause ${escapeHtml(evidence.clause_number)} · ` : ''}${pages}</span>` : ''}
                  ${finding.verified && hasQuote ? '<span class="badge bg-light text-secondary">Exact text match</span>' : ''}
                </div>
              </div>
              ${evidence?.status !== 'SATISFACTORY_REVIEW' ? `<div>
                <span class="clay-badge ${statusClass} text-uppercase" style="font-size: 0.7rem;">
                  ${finding.status || 'open'}
                </span>
              </div>` : ''}
            </div>

            ${finding.template_clause_title ? `<p class="small text-muted mb-2">Benchmark policy: ${escapeHtml(finding.template_clause_title)}</p>` : ''}
            ${evidence ? `<p class="small text-muted mb-2">Provenance: ${escapeHtml(evidence.provider)} · ${escapeHtml(formatClauseTitle(evidence.method))}</p>` : ''}

            <!-- Excerpt Box -->
            ${hasQuote ? `<div class="clay-quote-box ${riskBoxClass} mb-3">
              <div class="text-muted small fw-bold mb-1 d-flex align-items-center gap-1">
                <i class="bi bi-file-text"></i>
                <span>ORIGINAL CONTRACT TEXT:</span>
              </div>
              ${segments.map(segment => `<div class="fst-italic small text-dark" style="white-space: pre-wrap; overflow-wrap: break-word; word-break: normal;">${segments.length > 1 ? `<strong>Page ${escapeHtml(segment.page)}</strong><br>` : ''}${escapeHtml(segment.text)}</div>`).join('')}
            </div>` : ''}

            <!-- Risk Rationale -->
            <div class="mb-3 px-1">
              <div class="text-secondary small fw-bold mb-1 d-flex align-items-center gap-1">
                <i class="bi bi-shield-exclamation text-danger"></i>
                <span>${evidence?.status === 'SATISFACTORY_REVIEW' ? 'SAFEGUARDS IDENTIFIED' : allowRewrite || evidence?.status === 'OBSERVATION' ? 'REVIEW OBSERVATION' : 'COVERAGE OR VERIFICATION NOTE'}</span>
              </div>
              <p class="small text-secondary mb-0 fw-medium">${escapeHtml(finding.reason || '')}</p>
              ${(evidence?.related_checks || []).map(item => `<p class="small mt-1 mb-0">Related: ${escapeHtml(formatClauseTitle(item.category))} · Clause ${escapeHtml(item.clause_number)} · Page ${escapeHtml(item.page)}. ${escapeHtml(item.reason)}</p>`).join('')}
            </div>

            <!-- Proposed Redline & Rewrite Box -->
            ${allowRewrite ? `<div class="clay-rewrite-box mb-3">
              <div class="d-flex justify-content-between align-items-center mb-1">
                <span class="small fw-bold text-success d-flex align-items-center gap-1">
                  <i class="bi bi-magic"></i>
                  <span>${manual ? 'ASSOCIATE-EDITED REDLINE' : evidence?.method === 'structured_playbook' ? 'PLAYBOOK PROPOSAL' : 'PROPOSED REDLINE'}</span>
                </span>
                ${replacement ? `<button class="btn btn-sm btn-link text-success p-0 fw-bold copy-rewrite-btn text-decoration-none" data-rewrite="${encodeURIComponent(replacement)}">
                  <i class="bi bi-clipboard me-1"></i>Copy
                </button>` : ''}
              </div>

              <!-- Redline Diff View -->
              ${replacement && diffMarkup ? `<div class="p-2 mb-2 rounded bg-white border" style="font-size: 0.82rem; line-height: 1.6;">
                <div class="small text-muted fw-bold mb-1 d-flex justify-content-between align-items-center" style="font-size: 0.68rem;">
                  <span>VISUAL REDLINE (DELETIONS / ADDITIONS):</span>
                  <span class="badge bg-slate-100 text-slate-600 border py-0 px-1.5 font-normal">Auto-Diff</span>
                </div>
                <div class="text-slate-800 redline-diff-content font-mono-sm" style="white-space:pre-wrap;overflow-wrap:break-word;word-break:normal">
                  ${diffMarkup}
                </div>
              </div>` : ''}
              ${replacement && !diffMarkup ? '<p class="small">Redline unavailable. Compare the original source text and the proposal separately.</p>' : ''}

              <!-- Clean Rewrite Text -->
              <div class="small text-secondary mb-2 rewrite-text" id="rewrite-text-${finding.id}" style="font-size: 0.8rem;">
                <div class="d-flex align-items-center justify-content-between gap-2 mb-1">
                  <span class="text-muted fw-bold" style="font-size: 0.68rem;">${escapeHtml(proposalKind || 'CLEAN REPLACEMENT CLAUSE')}
                    ${manual ? '<span class="badge bg-primary-subtle text-primary-emphasis">Associate edited</span>' : replacement ? `<span class="badge bg-light text-secondary">${evidence?.method === 'structured_playbook' ? 'Playbook language' : 'AI suggested'}</span>` : ''}
                  </span>
                  ${this.canSubmit && this.isEditable() ? `<button type="button" class="btn btn-outline-primary btn-sm edit-clause-btn" data-id="${finding.id}">Edit Clause</button>` : ''}
                </div>
                <div style="white-space: pre-wrap; overflow-wrap: anywhere;">${escapeHtml(replacement || evidence?.negotiation_guidance || 'No replacement recorded.')}</div>
                ${replacement && evidence?.method === 'structured_playbook' ? '<p class="small mb-0">This proposal addresses the flagged issue. Review unaffected terms before incorporating it.</p>' : ''}
              </div>
              ${manual && finding.suggested_rewrite ? `<details class="small mb-2">
                <summary>AI suggestion</summary>
                <div class="pt-1" style="white-space: pre-wrap; overflow-wrap: anywhere;">${escapeHtml(finding.suggested_rewrite)}</div>
              </details>` : ''}
              ${originalSuggestion != null && originalSuggestion !== finding.suggested_rewrite ? `<details class="small mb-2">
                <summary>Original AI suggestion</summary>
                <div class="pt-1" style="white-space: pre-wrap; overflow-wrap: anywhere;">${escapeHtml(originalSuggestion)}</div>
              </details>` : ''}

              <!-- Tone & Regenerate Controls -->
              <div class="${this.isEditable() && (!evidence || (finding.template_clause_id && evidence.method !== 'structured_playbook')) ? 'd-flex' : 'd-none'} align-items-center gap-2 pt-2 border-top border-success-subtle">
                <span class="small text-muted fw-semibold">Tone:</span>
                <select class="form-select form-select-sm py-0 tone-select" style="width: auto; font-size: 0.75rem;" id="tone-${finding.id}">
                  <option value="neutral" selected>Neutral</option>
                  <option value="firm">Firm</option>
                </select>
                <button class="btn btn-outline-success btn-sm py-0 regenerate-btn" style="font-size: 0.75rem;" data-id="${finding.id}">
                  <i class="bi bi-arrow-repeat me-1"></i>Regenerate AI
                </button>
              </div>
            </div>` : ''}

            <!-- Card Actions -->
            <div class="d-flex justify-content-between align-items-center pt-2 border-top">
              <div class="${this.isEditable() && evidence?.status !== 'SATISFACTORY_REVIEW' ? 'd-flex' : 'd-none'} gap-2">
                <button class="btn btn-sm ${finding.status === 'accepted' ? 'btn-success' : 'btn-outline-success'} status-btn py-1 px-3" data-id="${finding.id}" data-status="accepted" ${finding.status === 'accepted' ? 'disabled' : ''}>
                  <i class="bi bi-check2 me-1"></i>Accept
                </button>
                <button class="btn btn-sm ${finding.status === 'dismissed' ? 'btn-secondary' : 'btn-outline-secondary'} status-btn py-1 px-3" data-id="${finding.id}" data-status="dismissed" ${finding.status === 'dismissed' ? 'disabled' : ''}>
                  <i class="bi bi-x me-1"></i>Dismiss
                </button>
              </div>

              <button class="btn btn-sm btn-link text-secondary p-0 toggle-comments-btn text-decoration-none fw-semibold" data-id="${finding.id}">
                <i class="bi bi-chat-dots me-1"></i>Comments (<span id="comment-count-${finding.id}">0</span>)
              </button>
            </div>

            <!-- Comments Section -->
            <div class="comments-section mt-3 pt-2 border-top d-none" id="comments-section-${finding.id}">
              <div class="comments-list small mb-2" id="comments-list-${finding.id}">
                <span class="text-muted">Loading comments...</span>
              </div>
              <div class="input-group input-group-sm ${this.isEditable() ? '' : 'd-none'}">
                <input type="text" class="form-control comment-input" id="comment-input-${finding.id}" placeholder="Type review comment...">
                <button class="btn btn-primary add-comment-btn px-3" data-id="${finding.id}">Post</button>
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
      ? '<button type="button" id="exportEvidenceBtn" class="btn btn-outline-secondary btn-sm">Download evidence</button>' : '';

    if (this.canSubmit && this.isEditable()) {
      return `
        <button id="submitApprovalBtn" class="btn btn-primary btn-sm px-3 py-1 shadow-sm fw-bold">
          <i class="bi bi-send-check me-1"></i>Sign and submit to Partner
        </button>
      `;
    }

    if (status === 'escalated') {
      return `
        <span class="clay-badge clay-badge-in-review">
          <i class="bi bi-hourglass-split me-1"></i>Pending Partner Decision
        </span>
        ${evidenceButton}
      `;
    }

    if (status === 'approved') {
      return `
        <span class="clay-badge clay-badge-approved">
          <i class="bi bi-check-circle-fill me-1"></i>Contract Approved
        </span>
        ${evidenceButton}
      `;
    }

    if (status === 'rejected') {
      return `
        <span class="clay-badge clay-badge-rejected">
          <i class="bi bi-x-circle-fill me-1"></i>Contract Rejected
        </span>
        ${evidenceButton}
      `;
    }

    return '';
  }

  openClauseEditor(finding) {
    if (!finding || !this.canSubmit || !this.isEditable()) return;
    const revision = this.contract.review_revision;
    const dialog = document.createElement('dialog');
    dialog.className = 'rounded-3 border shadow p-4';
    dialog.setAttribute('aria-labelledby', 'edit-clause-title');
    dialog.style.width = 'min(42rem, calc(100vw - 2rem))';
    dialog.innerHTML = `
      <form class="d-grid gap-3">
        <h2 id="edit-clause-title" class="h5 mb-0">Edit Clause</h2>
        <label for="clause-edit-replacement" class="form-label mb-0">Replacement clause</label>
        <textarea id="clause-edit-replacement" class="form-control" rows="7" maxlength="16000" required></textarea>
        <p class="small text-danger mb-0" role="alert" hidden></p>
        <div class="d-flex justify-content-end gap-2">
          <button type="button" class="btn btn-outline-secondary" data-cancel>Cancel</button>
          <button type="submit" class="btn btn-primary">Save</button>
        </div>
      </form>`;
    const text = dialog.querySelector('textarea');
    const save = dialog.querySelector('[type="submit"]');
    const cancel = dialog.querySelector('[data-cancel]');
    const message = dialog.querySelector('[role="alert"]');
    text.value = finding.associate_replacement ?? finding.suggested_rewrite ?? '';
    cancel.addEventListener('click', () => dialog.close());
    dialog.addEventListener('cancel', event => {
      if (save.disabled) event.preventDefault();
    });
    dialog.addEventListener('close', () => {
      dialog.remove();
      this.container.querySelector(`.edit-clause-btn[data-id="${finding.id}"]`)?.focus();
    }, { once: true });
    dialog.querySelector('form').addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      if (!text.value.trim() || new TextEncoder().encode(text.value).length > 16000) {
        message.textContent = 'Enter a nonempty replacement clause of at most 16,000 UTF-8 bytes.';
        message.hidden = false;
        return;
      }
      save.disabled = cancel.disabled = text.disabled = true;
      message.hidden = true;
      try {
        const { finding_id, review_revision, ...edit } = await api.patch(`/findings/${finding.id}/rewrite`, {
          replacement_text: text.value, review_revision: revision,
        });
        if (finding_id !== finding.id) throw new Error('The saved clause did not match this finding. Refresh the review.');
        Object.assign(finding, edit);
        this.contract.review_revision = review_revision;
        this.render();
        dialog.close();
        showToast('Associate-edited replacement saved.', 'success');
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
    // Risk filter buttons
    this.container.querySelectorAll('.risk-filter-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeRiskFilter = btn.getAttribute('data-risk');
        this.render();
      });
    });

    // Clause filter dropdown
    const clauseSelect = this.container.querySelector('#clauseTypeSelect');
    if (clauseSelect) {
      clauseSelect.addEventListener('change', (e) => {
        this.activeClauseFilter = e.target.value;
        this.render();
      });
    }

    // Card click -> jump to PDF page
    this.container.querySelectorAll('.finding-card').forEach((card) => {
      card.addEventListener('click', (e) => {
        // Prevent if clicking on buttons or inputs
        if (['BUTTON', 'INPUT', 'SELECT', 'A', 'I'].includes(e.target.tagName)) return;
        const findingId = card.getAttribute('data-id');
        const page = parseInt(card.getAttribute('data-page'), 10);
        if (page > 0 && this.onSelectFinding) {
          this.onSelectFinding(findingId, page);
        }
      });
    });

    // Copy rewrite
    this.container.querySelectorAll('.copy-rewrite-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const text = decodeURIComponent(btn.getAttribute('data-rewrite'));
        navigator.clipboard.writeText(text);
        showToast('Suggested rewrite copied to clipboard!', 'success');
      });
    });

    this.container.querySelectorAll('.edit-clause-btn').forEach(button => {
      button.addEventListener('click', event => {
        event.stopPropagation();
        this.openClauseEditor(this.findings.find(finding => finding.id === button.dataset.id));
      });
    });

    // Regenerate rewrite
    this.container.querySelectorAll('.regenerate-btn').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const findingId = btn.getAttribute('data-id');
        const toneSelect = document.getElementById(`tone-${findingId}`);
        const tone = toneSelect ? toneSelect.value : 'neutral';

        btn.disabled = true;
        btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Rewriting...';

        try {
          const res = await api.post(`/findings/${findingId}/rewrite`, { tone, review_revision: this.contract.review_revision });
          this.contract.review_revision = res.review_revision;
          const finding = this.findings.find((item) => item.id === findingId);
          if (finding) {
            finding.suggested_rewrite = res.suggested_rewrite;
            finding.original_suggested_rewrite = res.original_suggested_rewrite;
          }
          this.render();
          showToast(`Regenerated rewrite with ${tone} tone!`, 'success');
        } catch (err) {
          showToast('Failed to regenerate rewrite: ' + err.message, 'danger');
        } finally {
          btn.disabled = false;
          btn.innerHTML = '<i class="bi bi-arrow-repeat me-1"></i>Regenerate AI';
        }
      });
    });

    // Update finding status (accept/dismiss)
    this.container.querySelectorAll('.status-btn').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const findingId = btn.getAttribute('data-id');
        const newStatus = btn.getAttribute('data-status');

        try {
          const res = await api.patch(`/findings/${findingId}`, { status: newStatus, review_revision: this.contract.review_revision });
          this.contract.review_revision = res.review_revision;
          showToast(`Finding marked as ${newStatus}.`, 'success');

          // Update finding object locally and notify
          const f = this.findings.find((x) => x.id === findingId);
          if (f) f.status = newStatus;
          this.render();

          if (this.onStatusChange) {
            this.onStatusChange(findingId, newStatus);
          }
        } catch (err) {
          showToast('Failed to update status: ' + err.message, 'danger');
        }
      });
    });

    // Toggle comments
    this.container.querySelectorAll('.toggle-comments-btn').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const findingId = btn.getAttribute('data-id');
        const section = document.getElementById(`comments-section-${findingId}`);
        if (!section) return;

        if (section.classList.contains('d-none')) {
          section.classList.remove('d-none');
          await this.loadComments(findingId);
        } else {
          section.classList.add('d-none');
        }
      });
    });

    // Add comment
    this.container.querySelectorAll('.add-comment-btn').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const findingId = btn.getAttribute('data-id');
        const input = document.getElementById(`comment-input-${findingId}`);
        const body = input.value.trim();
        if (!body) return;

        btn.disabled = true;
        try {
          const res = await api.post(`/findings/${findingId}/comments`, { body, review_revision: this.contract.review_revision });
          this.contract.review_revision = res.review_revision;
          input.value = '';
          await this.loadComments(findingId);
          showToast('Comment added.', 'success');
        } catch (err) {
          showToast('Failed to post comment: ' + err.message, 'danger');
        } finally {
          btn.disabled = false;
        }
      });
    });

    // Submit for approval button
    const submitBtn = this.container.querySelector('#submitApprovalBtn');
    if (submitBtn) {
      submitBtn.addEventListener('click', async () => {
        submitBtn.disabled = true;
        try {
          const res = await signReview(this.contract);
          if (!res) return;
          showToast('Signed review submitted. The Partner can decide after checkpoint verification.', 'success');
          Object.assign(this.contract, res.contract);
          this.onSubmitted?.();
          this.render();
        } catch (err) {
          showToast('Failed to submit for approval: ' + err.message, 'danger');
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
        showToast('Evidence download failed: ' + error.message, 'danger');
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
        listEl.innerHTML = '<span class="text-muted fst-italic">No comments yet.</span>';
        return;
      }

      listEl.innerHTML = comments
        .map(
          (c) => `
        <div class="p-2 mb-1 rounded bg-light border">
          <div class="d-flex justify-content-between align-items-center mb-1">
            <span class="fw-semibold text-primary" style="font-size: 0.75rem;">${escapeHtml(c.user_name || 'User')}</span>
            <span class="text-muted" style="font-size: 0.65rem;">${new Date(c.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
          </div>
          <div class="text-dark" style="font-size: 0.8rem;">${escapeHtml(c.body)}</div>
        </div>
      `
        )
        .join('');
    } catch (err) {
      listEl.textContent = `Failed to load comments: ${err.message}`;
    }
  }

  focusFinding(findingId) {
    const card = document.getElementById(`finding-card-${findingId}`);
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      card.classList.add('active-card');
      setTimeout(() => {
        card.classList.remove('active-card');
      }, 2500);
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
