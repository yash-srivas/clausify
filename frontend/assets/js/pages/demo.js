/**
 * Sandbox Page Controller
 */
import { renderNavbar } from '../auth.js';
import { showToast } from '../toast.js';

const SAMPLES = {
  liability: {
    tag: 'Limitation of liability',
    text: 'Neither party shall limit its liability for indirect, special, incidental, or consequential damages. Vendor total aggregate liability arising under or relating to this Agreement shall be wholly unlimited for any breach of performance warranty or data disruption event.',
    title: 'Uncapped consequential liability exposure',
    score: '88',
    severity: 'high',
    severityLabel: 'High risk',
    explanation: 'Removes standard liability caps and exposes the customer to unbounded consequential damages.',
    benchmark: 'Neither party aggregate liability shall exceed the fees paid or payable in the twelve (12) months preceding the claim.',
    diffs: {
      firm: 'Vendor total aggregate liability <span class="redline-del">shall be wholly unlimited for any breach</span> <span class="redline-add">shall not exceed the total fees paid or payable in the twelve (12) months preceding the claim</span>.',
      neutral: 'Each party aggregate liability <span class="redline-del">shall be wholly unlimited</span> <span class="redline-add">shall be capped at twelve (12) months of fees paid, excluding confidentiality and indemnification</span>.',
      aggressive: 'Vendor aggregate liability <span class="redline-del">shall be wholly unlimited</span> <span class="redline-add">shall be capped at 2x annual fees, with no cap for data breaches or IP infringement</span>.',
    },
  },
  termination: {
    tag: 'Termination notice',
    text: 'Vendor may terminate this Agreement immediately upon written notice at its sole discretion for convenience. Customer may only terminate upon expiration of the five-year initial term and subject to payment of the full remaining contract balance.',
    title: 'Asymmetric termination rights',
    score: '75',
    severity: 'high',
    severityLabel: 'High risk',
    explanation: 'Allows vendor immediate termination for convenience while locking customer into a five-year term.',
    benchmark: 'Either party may terminate this Agreement without cause upon at least thirty (30) days prior written notice.',
    diffs: {
      firm: 'Vendor may terminate <span class="redline-del">immediately upon written notice</span> <span class="redline-add">upon thirty (30) days prior written notice</span>, and Customer <span class="redline-add">shall have reciprocal termination rights with a pro-rata refund</span>.',
      neutral: 'Either party may terminate <span class="redline-del">immediately for convenience</span> <span class="redline-add">upon thirty (30) days prior written notice prior to renewal</span>.',
      aggressive: 'Vendor <span class="redline-del">may terminate immediately for convenience</span> <span class="redline-add">may terminate only for uncured material breach after thirty (30) days written notice</span>.',
    },
  },
  indemnity: {
    tag: 'Indemnification',
    text: 'Customer shall defend, indemnify, and hold Vendor and its affiliates harmless against all third-party claims, government investigations, losses, and legal costs arising from use of the Services regardless of Vendor negligence.',
    title: 'One-sided customer indemnity',
    score: '92',
    severity: 'high',
    severityLabel: 'High risk',
    explanation: 'Requires customer to indemnify vendor even for vendor negligence or misconduct.',
    benchmark: 'Each party shall defend and indemnify the other against third-party claims arising from its material breach, gross negligence, or IP infringement.',
    diffs: {
      firm: '<span class="redline-add">Each party shall mutually defend and indemnify the other</span>, excluding <span class="redline-del">regardless of Vendor negligence</span> <span class="redline-add">claims resulting from the indemnified party own negligence or willful misconduct</span>.',
      neutral: 'Customer indemnity <span class="redline-del">regardless of Vendor negligence</span> <span class="redline-add">shall be mutual and limited to third-party claims caused by the indemnifying party breach</span>.',
      aggressive: '<span class="redline-del">Customer shall defend and indemnify Vendor regardless of Vendor negligence</span> <span class="redline-add">Vendor shall indemnify Customer against all third-party IP infringement and data breach claims</span>.',
    },
  },
  data_privacy: {
    tag: 'Data privacy and security',
    text: 'Vendor may collect, commercialize, and sell aggregated customer telemetry and usage datasets. In the event of a security compromise, Vendor shall notify Customer within thirty days of internal resolution.',
    title: 'Data monetization and delayed breach notice',
    score: '95',
    severity: 'high',
    severityLabel: 'High risk',
    explanation: 'GDPR requires regulator notification within 72 hours; this playbook asks vendors to notify the customer within 24 hours and prohibits selling customer data.',
    benchmark: 'Vendor shall notify Customer within twenty-four (24) hours of confirming a personal data breach and shall not sell or commercialize Customer data.',
    diffs: {
      firm: 'Vendor <span class="redline-del">may commercialize and sell aggregated customer telemetry</span> <span class="redline-add">shall not sell or commercialize Customer data</span>, notifying Customer within <span class="redline-del">thirty days</span> <span class="redline-add">twenty-four (24) hours</span> of any confirmed breach.',
      neutral: 'Vendor <span class="redline-del">may sell aggregated customer telemetry</span> <span class="redline-add">may use anonymized telemetry only to operate the service</span> and shall notify Customer within <span class="redline-del">thirty days</span> <span class="redline-add">forty-eight (48) hours</span>.',
      aggressive: 'Vendor <span class="redline-del">may collect and sell telemetry</span> <span class="redline-add">shall process Customer data solely on documented instructions</span> and notify Customer within <span class="redline-del">thirty days</span> <span class="redline-add">twenty-four (24) hours with full remediation logs</span>.',
    },
  },
  ip_ownership: {
    tag: 'Intellectual property',
    text: 'Customer hereby assigns to Vendor all right, title, and interest in any feedback, configurations, workflows, and derivative works created using the Services, including any pre-existing Customer materials incorporated therein.',
    title: 'Overbroad IP assignment',
    score: '84',
    severity: 'high',
    severityLabel: 'High risk',
    explanation: 'Transfers ownership of customer workflows and pre-existing materials to the vendor.',
    benchmark: 'Each party retains ownership of its pre-existing intellectual property and Customer retains all rights in Customer Data and Customer-created configurations.',
    diffs: {
      firm: 'Customer <span class="redline-del">hereby assigns to Vendor all right, title, and interest in configurations, workflows, and pre-existing materials</span> <span class="redline-add">retains all right, title, and interest in Customer Data, workflows, and pre-existing intellectual property</span>.',
      neutral: 'Vendor owns the core platform, while Customer <span class="redline-del">assigns all configurations and workflows</span> <span class="redline-add">retains ownership of its pre-existing materials and grants a limited license solely to provide the Services</span>.',
      aggressive: '<span class="redline-del">Customer hereby assigns to Vendor</span> <span class="redline-add">Customer retains exclusive ownership of all Customer Data, workflows, outputs, and deliverables</span>.',
    },
  },
  confidentiality: {
    tag: 'Confidentiality',
    text: 'Customer obligations of non-disclosure shall survive indefinitely in perpetuity following termination of this Agreement, whereas Vendor obligations of confidentiality shall expire upon termination.',
    title: 'Asymmetric confidentiality term',
    score: '64',
    severity: 'med',
    severityLabel: 'Medium risk',
    explanation: 'Imposes perpetual confidentiality on customer while vendor obligations expire immediately at termination.',
    benchmark: 'Mutual confidentiality obligations shall survive for three (3) years following termination, with trade secrets protected as long as they remain trade secrets.',
    diffs: {
      firm: 'Each party confidentiality obligations <span class="redline-del">shall survive indefinitely for Customer while Vendor expires upon termination</span> <span class="redline-add">shall be mutual and survive for three (3) years following termination</span>.',
      neutral: 'Mutual confidentiality obligations <span class="redline-del">shall survive indefinitely</span> <span class="redline-add">shall survive for five (5) years following termination</span>.',
      aggressive: 'Vendor confidentiality obligations <span class="redline-del">shall expire upon termination</span> <span class="redline-add">shall survive for five (5) years (and indefinitely for Customer Data and trade secrets)</span>.',
    },
  },
};

const ALIASES = {
  data_protection: 'data_privacy',
  intellectual_property: 'ip_ownership',
  auto_renewal: 'termination',
};

let activeKey = 'liability';

function resolveKey(raw) {
  if (!raw) return 'liability';
  if (SAMPLES[raw]) return raw;
  if (ALIASES[raw] && SAMPLES[ALIASES[raw]]) return ALIASES[raw];
  return 'liability';
}

function updateCustomNotice() {
  const input = document.getElementById('clauseInput');
  const notice = document.getElementById('customTextNotice');
  const sampleLabel = document.getElementById('sampleResultLabel');
  const current = SAMPLES[activeKey];
  const isCustom = input && current && input.value.trim() !== current.text.trim();
  if (notice) notice.classList.toggle('hidden', !isCustom);
  if (sampleLabel) sampleLabel.classList.toggle('hidden', !isCustom);
}

function renderResults() {
  const data = SAMPLES[activeKey];
  if (!data) return;
  const tone = document.getElementById('toneSelect').value || 'firm';
  const dotClass = data.severity === 'high' ? 'dot-high' : data.severity === 'med' ? 'dot-med' : 'dot-low';
  const toneLabel = tone.charAt(0).toUpperCase() + tone.slice(1);

  document.getElementById('resSeverityBadge').innerHTML = `<span class="dot ${dotClass}"></span>${data.severityLabel}`;
  document.getElementById('resRiskTitle').textContent = data.title;
  document.getElementById('resScore').textContent = data.score;
  document.getElementById('resExplanation').textContent = data.explanation;
  document.getElementById('resBenchmark').textContent = data.benchmark;
  document.getElementById('resRedlineDiff').innerHTML = data.diffs[tone] || data.diffs.firm;
  document.getElementById('resToneBadge').textContent = `Redline · ${toneLabel}`;
  updateCustomNotice();
}

function loadSample(key) {
  activeKey = resolveKey(key);
  const data = SAMPLES[activeKey];
  document.querySelectorAll('.sample-btn').forEach((b) => {
    b.classList.toggle('is-active', b.getAttribute('data-sample') === activeKey);
  });
  document.getElementById('clauseInput').value = data.text;
  document.getElementById('clauseTypeTag').textContent = data.tag;
  renderResults();
}

document.addEventListener('DOMContentLoaded', () => {
  renderNavbar('public-sandbox');

  document.querySelectorAll('.sample-btn').forEach((btn) => {
    btn.addEventListener('click', () => loadSample(btn.getAttribute('data-sample')));
  });

  document.getElementById('clauseInput').addEventListener('input', updateCustomNotice);
  document.getElementById('analyzeBtn').addEventListener('click', renderResults);
  document.getElementById('toneSelect').addEventListener('change', renderResults);

  document.getElementById('copyRedlineBtn').addEventListener('click', () => {
    const text = document.getElementById('resRedlineDiff').innerText;
    navigator.clipboard.writeText(text);
    showToast('Redline copied to clipboard.', 'success');
  });

  const qClause = new URLSearchParams(window.location.search).get('clause');
  loadSample(qClause);
});
