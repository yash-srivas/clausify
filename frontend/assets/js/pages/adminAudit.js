/**
 * Admin Audit Log & System Status Controller
 */
import { api } from '../api.js';
import { requireAuth, renderNavbar } from '../auth.js';

let currentPage = 1;
const limit = 20;
let totalPages = 1;
const esc = (s) => (window.UI ? window.UI.escapeHtml(s) : String(s ?? ''));

document.addEventListener('DOMContentLoaded', async () => {
  const admin = requireAuth(['admin']);
  if (!admin) return;

  renderNavbar('admin-audit');
  setupFilters();
  setupPagination();

  document.getElementById('refreshAuditBtn').addEventListener('click', () => {
    loadHealth();
    loadAuditLogs();
  });

  await loadHealth();
  await loadAuditLogs();
});

function setStatusIndicator(badgeEl, textEl, label, dotClass, tooltip) {
  if (textEl) textEl.textContent = label;
  const dot = badgeEl?.querySelector('.dot');
  if (dot) dot.className = `dot ${dotClass}`;
  if (badgeEl) {
    if (tooltip) badgeEl.setAttribute('title', tooltip);
    else badgeEl.removeAttribute('title');
  }
}

async function loadHealth() {
  const backendBadge = document.getElementById('backendHealthBadge');
  const backendText = document.getElementById('backendHealthText');
  const aiBadge = document.getElementById('aiHealthBadge');
  const aiText = document.getElementById('aiHealthText');
  const dbBadge = document.getElementById('dbHealthBadge');
  const dbText = document.getElementById('dbHealthText');

  try {
    const health = await api.get('/admin/health');

    setStatusIndicator(backendBadge, backendText, 'API online', 'dot-ok', '');

    const aiVal = typeof health.ai_service === 'string' ? health.ai_service : health.ai_service?.status;
    if (aiVal === 'healthy' || aiVal === 'online' || aiVal === 'ok') {
      setStatusIndicator(aiBadge, aiText, 'AI service online', 'dot-ok', '');
    } else {
      const stateLabel = aiVal ? String(aiVal) : 'unavailable';
      setStatusIndicator(aiBadge, aiText, `AI service ${stateLabel}`, 'dot-warn', `AI service reported: ${stateLabel}`);
    }

    const dbVal = typeof health.database === 'string' ? health.database : health.database?.status;
    if (dbVal === 'connected' || dbVal === 'healthy' || dbVal === 'ok') {
      setStatusIndicator(dbBadge, dbText, 'Database connected', 'dot-ok', '');
    } else {
      const stateLabel = dbVal ? String(dbVal) : 'disconnected';
      setStatusIndicator(dbBadge, dbText, `Database ${stateLabel}`, 'dot-down', `Database reported: ${stateLabel}`);
    }
  } catch (err) {
    setStatusIndicator(backendBadge, backendText, 'API error', 'dot-down', err.message);
    setStatusIndicator(aiBadge, aiText, 'AI service unknown', 'dot-warn', 'Unable to reach health endpoint');
    setStatusIndicator(dbBadge, dbText, 'Database unknown', 'dot-warn', 'Unable to reach health endpoint');
  }
}

async function loadAuditLogs() {
  const tbody = document.getElementById('auditTableBody');
  const entity = document.getElementById('entityFilterSelect').value;
  const action = document.getElementById('actionFilterInput').value.trim();

  try {
    const res = await api.get('/admin/audit-logs', {
      page: currentPage,
      limit,
      entity: entity || undefined,
      action: action || undefined,
    });

    const logs = res.audit_logs || res.logs || [];
    const pagination = res.pagination || { totalPages: 1, total: logs.length };
    totalPages = pagination.totalPages || 1;
    updatePaginationUI(pagination);

    if (logs.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7"><div class="empty-state">No audit events found.</div></td></tr>';
      return;
    }

    tbody.innerHTML = logs
      .map((log) => {
        const timeStr = new Date(log.created_at).toLocaleDateString([], {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        });
        return `
          <tr>
            <td class="text-muted" style="white-space:nowrap;">${timeStr}</td>
            <td>
              <div style="font-weight:500;">${esc(log.user_name || 'System')}</div>
              <div class="text-xs text-muted">${esc(log.user_email || '—')}</div>
            </td>
            <td class="mono text-xs">${esc(log.action)}</td>
            <td class="text-muted">${esc(log.entity)}</td>
            <td class="mono text-xs text-muted" style="max-width:140px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(log.entity_id || '—')}</td>
            <td class="mono text-xs text-muted">${esc(log.ip || '—')}</td>
            <td class="table-actions">
              <button type="button" class="link inspect-btn" data-meta="${encodeURIComponent(JSON.stringify(log.metadata || {}, null, 2))}">Inspect</button>
            </td>
          </tr>
        `;
      })
      .join('');

    tbody.querySelectorAll('.inspect-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const meta = decodeURIComponent(btn.getAttribute('data-meta'));
        document.getElementById('metaContent').textContent = meta;
        window.UI.drawer.open('metadataModal');
      });
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="sev-high-text">Failed to load audit log: ${esc(err.message)}</td></tr>`;
  }
}

function setupFilters() {
  const entitySelect = document.getElementById('entityFilterSelect');
  const actionInput = document.getElementById('actionFilterInput');

  entitySelect.addEventListener('change', () => {
    currentPage = 1;
    loadAuditLogs();
  });

  let debounceTimer = null;
  actionInput.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      currentPage = 1;
      loadAuditLogs();
    }, 400);
  });
}

function setupPagination() {
  document.getElementById('prevPageBtn').addEventListener('click', () => {
    if (currentPage > 1) {
      currentPage--;
      loadAuditLogs();
    }
  });
  document.getElementById('nextPageBtn').addEventListener('click', () => {
    if (currentPage < totalPages) {
      currentPage++;
      loadAuditLogs();
    }
  });
}

function updatePaginationUI(pagination) {
  document.getElementById('paginationLabel').textContent = `Page ${currentPage} of ${totalPages} (${pagination.total || 0} events)`;
  document.getElementById('prevPageBtn').disabled = currentPage <= 1;
  document.getElementById('nextPageBtn').disabled = currentPage >= totalPages;
}
