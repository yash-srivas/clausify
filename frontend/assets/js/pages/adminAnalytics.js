/**
 * Admin Analytics Page Controller
 */
import { api } from '../api.js';
import { requireAuth, renderNavbar } from '../auth.js';
import { showToast } from '../toast.js';

let timelineChart = null;
let statusChart = null;
let clauseChart = null;
let tokenChart = null;
let cachedAnalyticsData = null;

document.addEventListener('DOMContentLoaded', async () => {
  const admin = requireAuth(['admin']);
  if (!admin) return;

  renderNavbar('admin-analytics');
  document.getElementById('refreshAnalyticsBtn').addEventListener('click', () => loadAnalytics());

  const observer = new MutationObserver(() => {
    if (cachedAnalyticsData) renderCharts(cachedAnalyticsData);
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] });

  await loadAnalytics();
});

async function loadAnalytics() {
  try {
    const data = await api.get('/admin/analytics');
    cachedAnalyticsData = data;
    updateKPIs(data);
    renderCharts(data);
  } catch (err) {
    showToast('Failed to load analytics: ' + err.message, 'error');
  }
}

function updateKPIs(data) {
  document.getElementById('kpiProcessed').textContent = data.contracts_processed || 0;

  const avg = data.avg_risk_score || 0;
  document.getElementById('kpiAvgScore').textContent = `${avg}/100`;

  let band = 'Low risk';
  if (avg >= 67) band = 'High risk';
  else if (avg >= 34) band = 'Medium risk';
  document.getElementById('kpiAvgBand').textContent = band;

  if (data.top_flagged_clause_types && data.top_flagged_clause_types.length > 0) {
    const top = data.top_flagged_clause_types[0];
    document.getElementById('kpiTopClause').textContent = formatClauseTitle(top.clause_type);
    document.getElementById('kpiTopClauseCount').textContent = `${top.flag_count} findings`;
  } else {
    document.getElementById('kpiTopClause').textContent = 'None';
    document.getElementById('kpiTopClauseCount').textContent = 'No findings yet';
  }

  let totalTokens = 0;
  if (Array.isArray(data.api_usage)) {
    data.api_usage.forEach((u) => {
      totalTokens += parseInt(u.tokens_in || 0, 10) + parseInt(u.tokens_out || 0, 10);
    });
  }
  document.getElementById('kpiTotalTokens').textContent = totalTokens.toLocaleString();
}

function toggleChartEmpty(canvasId, emptyId, isEmpty) {
  const canvas = document.getElementById(canvasId);
  const empty = document.getElementById(emptyId);
  if (canvas) canvas.classList.toggle('hidden', isEmpty);
  if (empty) empty.classList.toggle('hidden', !isEmpty);
}

function renderCharts(data) {
  if (!window.Chart) return;
  const theme = window.UI ? window.UI.chartTheme() : {
    text: '#111827',
    muted: '#5B6270',
    border: '#E5E7EB',
    accent: '#4F46E5',
    high: '#DC2626',
    med: '#B45309',
    low: '#15803D',
    neutral: '#9CA3AF',
  };

  // 1. Contracts over time
  if (timelineChart) { timelineChart.destroy(); timelineChart = null; }
  const days = (data.contracts_per_day || []).map((d) => d.day);
  const dayCounts = (data.contracts_per_day || []).map((d) => parseInt(d.count, 10));
  const timelineEmpty = dayCounts.length === 0;
  toggleChartEmpty('timelineChart', 'timelineEmpty', timelineEmpty);
  if (!timelineEmpty) {
    timelineChart = new window.Chart(document.getElementById('timelineChart').getContext('2d'), {
      type: 'line',
      data: {
        labels: days,
        datasets: [{
          label: 'Contracts',
          data: dayCounts,
          borderColor: theme.accent,
          backgroundColor: 'transparent',
          borderWidth: 2,
          tension: 0.2,
          pointRadius: 3,
          pointBackgroundColor: theme.accent,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          y: { beginAtZero: true, ticks: { precision: 0, color: theme.muted, font: { size: 12 } }, grid: { color: theme.border } },
          x: { ticks: { color: theme.muted, font: { size: 12 } }, grid: { display: false } },
        },
      },
    });
  }

  // 2. Matters by status (horizontal bar, never donut)
  if (statusChart) { statusChart.destroy(); statusChart = null; }
  const breakdown = data.status_breakdown || {};
  const statusLabels = Object.keys(breakdown);
  const statusCounts = Object.values(breakdown).map((v) => parseInt(v, 10));
  const statusEmpty = statusLabels.length === 0 || statusCounts.every((v) => v === 0);
  toggleChartEmpty('statusChart', 'statusEmpty', statusEmpty);
  if (!statusEmpty) {
    statusChart = new window.Chart(document.getElementById('statusChart').getContext('2d'), {
      type: 'bar',
      data: {
        labels: statusLabels.map((s) => formatClauseTitle(s)),
        datasets: [{
          label: 'Matters',
          data: statusCounts,
          backgroundColor: theme.accent,
          borderRadius: 4,
          barThickness: 18,
        }],
      },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { beginAtZero: true, ticks: { precision: 0, color: theme.muted, font: { size: 12 } }, grid: { color: theme.border } },
          y: { ticks: { color: theme.muted, font: { size: 12 } }, grid: { display: false } },
        },
      },
    });
  }

  // 3. Top risk clauses (horizontal stacked bar; red only for high severity)
  if (clauseChart) { clauseChart.destroy(); clauseChart = null; }
  const clauses = data.top_flagged_clause_types || [];
  const clauseEmpty = clauses.length === 0;
  toggleChartEmpty('clauseChart', 'clauseEmpty', clauseEmpty);
  if (!clauseEmpty) {
    clauseChart = new window.Chart(document.getElementById('clauseChart').getContext('2d'), {
      type: 'bar',
      data: {
        labels: clauses.map((c) => formatClauseTitle(c.clause_type)),
        datasets: [
          { label: 'High', data: clauses.map((c) => parseInt(c.high_count || 0, 10)), backgroundColor: theme.high, barThickness: 16 },
          { label: 'Medium', data: clauses.map((c) => parseInt(c.medium_count || 0, 10)), backgroundColor: theme.neutral, barThickness: 16 },
          { label: 'Low', data: clauses.map((c) => parseInt(c.low_count || 0, 10)), backgroundColor: theme.border, barThickness: 16 },
        ],
      },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { position: 'top', labels: { color: theme.muted, boxWidth: 10, font: { size: 12 } } } },
        scales: {
          x: { stacked: true, beginAtZero: true, ticks: { precision: 0, color: theme.muted, font: { size: 12 } }, grid: { color: theme.border } },
          y: { stacked: true, ticks: { color: theme.muted, font: { size: 12 } }, grid: { display: false } },
        },
      },
    });
  }

  // 4. AI usage (line)
  if (tokenChart) { tokenChart.destroy(); tokenChart = null; }
  const usage = data.api_usage || [];
  const tokenEmpty = usage.length === 0;
  toggleChartEmpty('tokenChart', 'tokenEmpty', tokenEmpty);
  if (!tokenEmpty) {
    tokenChart = new window.Chart(document.getElementById('tokenChart').getContext('2d'), {
      type: 'line',
      data: {
        labels: usage.map((u) => String(u.service || '').toUpperCase()),
        datasets: [
          {
            label: 'Input tokens',
            data: usage.map((u) => parseInt(u.tokens_in || 0, 10)),
            borderColor: theme.accent,
            backgroundColor: 'transparent',
            borderWidth: 2,
            pointRadius: 3,
          },
          {
            label: 'Output tokens',
            data: usage.map((u) => parseInt(u.tokens_out || 0, 10)),
            borderColor: theme.neutral,
            backgroundColor: 'transparent',
            borderWidth: 2,
            pointRadius: 3,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { position: 'top', labels: { color: theme.muted, boxWidth: 10, font: { size: 12 } } } },
        scales: {
          y: { beginAtZero: true, ticks: { color: theme.muted, font: { size: 12 } }, grid: { color: theme.border } },
          x: { ticks: { color: theme.muted, font: { size: 12 } }, grid: { display: false } },
        },
      },
    });
  }
}

function formatClauseTitle(type) {
  if (!type) return 'General';
  return type
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
