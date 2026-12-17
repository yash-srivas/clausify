import { api } from '../api.js';
import { requireAuth, renderNavbar } from '../auth.js';
import { showToast } from '../toast.js';

document.addEventListener('DOMContentLoaded', async () => {
  const admin = requireAuth(['admin']);
  if (!admin) return;

  renderNavbar('admin-demo-data');

  document.getElementById('refreshSummaryBtn').addEventListener('click', loadSummary);
  document.getElementById('seedDemoBtn').addEventListener('click', handleSeed);
  document.getElementById('clearDemoBtn').addEventListener('click', () => handleClear('demo'));
  document.getElementById('resetAllBtn').addEventListener('click', () => {
    if (window.confirm('Reset all contracts, findings, approvals, evidence, and token usage?')) {
      handleClear('all');
    }
  });

  await loadSummary();
});

async function loadSummary() {
  try {
    const s = await api.get('/admin/demo-data/summary');
    document.getElementById('cntContracts').textContent = s.contracts ?? 0;
    document.getElementById('cntUsers').textContent = s.users ?? 0;
    document.getElementById('cntFindings').textContent = s.findings ?? 0;
    document.getElementById('cntTemplates').textContent = s.templates ?? 0;
    document.getElementById('cntTokens').textContent = Number(s.total_tokens || 0).toLocaleString();
    document.getElementById('cntAudit').textContent = s.audit_logs ?? 0;
  } catch (err) {
    showToast('Failed to load counts: ' + err.message, 'danger');
  }
}

async function handleSeed() {
  const btn = document.getElementById('seedDemoBtn');
  btn.disabled = true;
  try {
    const res = await api.post('/admin/demo-data/seed', {});
    showToast(res.message || 'Demo data seeded!', res.already_present ? 'info' : 'success');
    await loadSummary();
  } catch (err) {
    showToast('Failed to seed demo data: ' + err.message, 'danger');
  } finally {
    btn.disabled = false;
  }
}

async function handleClear(scope) {
  const btn = document.getElementById(scope === 'all' ? 'resetAllBtn' : 'clearDemoBtn');
  btn.disabled = true;
  try {
    const res = await api.post('/admin/demo-data/clear', { scope });
    showToast(res.message || 'Demo data cleared!', 'success');
    await loadSummary();
  } catch (err) {
    showToast('Failed to clear demo data: ' + err.message, 'danger');
  } finally {
    btn.disabled = false;
  }
}
