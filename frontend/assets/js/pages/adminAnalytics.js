/**
 * Admin Analytics Page Controller - Powered by Chart.js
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

  window.addEventListener('themechanged', () => {
    if (cachedAnalyticsData) {
      renderCharts(cachedAnalyticsData);
    }
  });

  window.addEventListener('modechanged', () => {
    if (cachedAnalyticsData) {
      renderCharts(cachedAnalyticsData);
    }
  });

  await loadAnalytics();
});

async function loadAnalytics() {
  try {
    const data = await api.get('/admin/analytics');
    cachedAnalyticsData = data;
    updateKPIs(data);
    renderCharts(data);
  } catch (err) {
    showToast('Failed to load analytics: ' + err.message, 'danger');
  }
}

function updateKPIs(data) {
  // Processed
  document.getElementById('kpiProcessed').textContent = data.contracts_processed || 0;

  // Avg Risk
  const avg = data.avg_risk_score || 0;
  document.getElementById('kpiAvgScore').textContent = `${avg}/100`;

  let band = 'LOW RISK';
  if (avg >= 67) band = 'HIGH RISK';
  else if (avg >= 34) band = 'MEDIUM RISK';
  document.getElementById('kpiAvgBand').textContent = `Benchmark Band: ${band}`;

  // Top Clause
  if (data.top_flagged_clause_types && data.top_flagged_clause_types.length > 0) {
    const top = data.top_flagged_clause_types[0];
    document.getElementById('kpiTopClause').textContent = formatClauseTitle(top.clause_type);
    document.getElementById('kpiTopClauseCount').textContent = `${top.flag_count} contract flags recorded`;
  } else {
    document.getElementById('kpiTopClause').textContent = 'None yet';
    document.getElementById('kpiTopClauseCount').textContent = 'No findings recorded';
  }

  // AI Tokens
  let totalTokens = 0;
  if (data.api_usage && Array.isArray(data.api_usage)) {
    data.api_usage.forEach((u) => {
      totalTokens += parseInt(u.tokens_in || 0, 10) + parseInt(u.tokens_out || 0, 10);
    });
  }
  document.getElementById('kpiTotalTokens').textContent = totalTokens.toLocaleString();
}

function getThemeChartPalette() {
  const theme = document.documentElement.getAttribute('data-theme') || 'default';
  const isDark = document.documentElement.getAttribute('data-mode') === 'dark';

  if (theme === 'default') {
    return {
      line: isDark ? '#60A5FA' : '#2563EB',
      lineBg: isDark ? 'rgba(96, 165, 250, 0.16)' : 'rgba(37, 99, 235, 0.12)',
      status: ['#EF4444', '#10B981', '#F59E0B', '#94A3B8', '#2563EB'],
      high: '#EF4444',
      med: '#F59E0B',
      low: '#10B981',
      tokenIn: isDark ? '#60A5FA' : '#2563EB',
      tokenOut: isDark ? '#94A3B8' : '#64748B',
      grid: isDark ? 'rgba(255, 255, 255, 0.08)' : '#E2E8F0',
      text: isDark ? '#F1F5F9' : '#0F172A',
    };
  }

  if (theme === 'monochrome') {
    return {
      line: isDark ? '#FAFAFA' : '#09090B',
      lineBg: isDark ? 'rgba(250, 250, 250, 0.08)' : 'rgba(9, 9, 11, 0.08)',
      status: isDark
        ? ['#FAFAFA', '#D4D4D8', '#A1A1AA', '#71717A', '#3F3F46']
        : ['#09090B', '#3F3F46', '#71717A', '#A1A1AA', '#D4D4D8'],
      high: isDark ? '#FAFAFA' : '#09090B',
      med: isDark ? '#D4D4D8' : '#71717A',
      low: isDark ? '#71717A' : '#A1A1AA',
      tokenIn: isDark ? '#FAFAFA' : '#27272A',
      tokenOut: isDark ? '#A1A1AA' : '#71717A',
      grid: isDark ? 'rgba(255, 255, 255, 0.08)' : '#E4E4E7',
      text: isDark ? '#FAFAFA' : '#09090B',
    };
  }
  if (theme === 'neo-brutalism') {
    return {
      line: isDark ? '#FFE600' : '#8B5CF6',
      lineBg: isDark ? 'rgba(255, 230, 0, 0.25)' : 'rgba(255, 230, 0, 0.4)',
      status: ['#FF5757', '#00E599', '#FFE600', '#38BDF8', '#8B5CF6'],
      high: '#FF5757',
      med: '#FFE600',
      low: '#00E599',
      tokenIn: isDark ? '#00F0FF' : '#38BDF8',
      tokenOut: isDark ? '#FFE600' : '#8B5CF6',
      grid: isDark ? 'rgba(255, 255, 255, 0.15)' : '#CBD5E1',
      text: isDark ? '#FFFFFF' : '#000000',
    };
  }
  if (theme === 'material-you') {
    return {
      line: isDark ? '#D0BCFF' : '#6750A4',
      lineBg: isDark ? 'rgba(208, 188, 255, 0.2)' : 'rgba(234, 221, 255, 0.45)',
      status: isDark
        ? ['#F2B8B5', '#85D996', '#FFDCC1', '#CAC4D0', '#D0BCFF']
        : ['#B3261E', '#146C2E', '#8A5100', '#49454F', '#21005D'],
      high: isDark ? '#F2B8B5' : '#B3261E',
      med: isDark ? '#FFDCC1' : '#8A5100',
      low: isDark ? '#85D996' : '#146C2E',
      tokenIn: isDark ? '#D0BCFF' : '#6750A4',
      tokenOut: isDark ? '#CCC2DC' : '#7D5260',
      grid: isDark ? 'rgba(255, 255, 255, 0.08)' : '#E7E0EC',
      text: isDark ? '#E6E0E9' : '#1D1B20',
    };
  }
  if (theme === 'neumorphism') {
    return {
      line: isDark ? '#60A5FA' : '#4D7CFE',
      lineBg: isDark ? 'rgba(96, 165, 250, 0.15)' : 'rgba(77, 124, 254, 0.12)',
      status: ['#EF4444', '#10B981', '#F59E0B', '#94A3B8', '#60A5FA'],
      high: '#EF4444',
      med: '#F59E0B',
      low: '#10B981',
      tokenIn: isDark ? '#60A5FA' : '#4D7CFE',
      tokenOut: isDark ? '#C084FC' : '#9C27B0',
      grid: isDark ? 'rgba(255, 255, 255, 0.06)' : '#D1D5DB',
      text: isDark ? '#E2E8F0' : '#31344B',
    };
  }
  if (theme === 'glassmorphism') {
    return {
      line: isDark ? '#A5B4FC' : '#818CF8',
      lineBg: isDark ? 'rgba(165, 180, 252, 0.2)' : 'rgba(129, 140, 248, 0.25)',
      status: ['rgba(239, 68, 68, 0.85)', 'rgba(16, 185, 129, 0.85)', 'rgba(245, 158, 11, 0.85)', 'rgba(148, 163, 184, 0.85)', 'rgba(129, 140, 248, 0.85)'],
      high: 'rgba(239, 68, 68, 0.85)',
      med: 'rgba(245, 158, 11, 0.85)',
      low: 'rgba(16, 185, 129, 0.85)',
      tokenIn: isDark ? 'rgba(56, 189, 248, 0.9)' : 'rgba(56, 189, 248, 0.85)',
      tokenOut: isDark ? 'rgba(192, 132, 252, 0.9)' : 'rgba(168, 85, 247, 0.85)',
      grid: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(203, 213, 225, 0.5)',
      text: isDark ? '#F8FAFC' : '#1E293B',
    };
  }
  // Default Claymorphism
  return {
    line: isDark ? '#818CF8' : '#6366F1',
    lineBg: isDark ? 'rgba(129, 140, 248, 0.2)' : 'rgba(99, 102, 241, 0.15)',
    status: ['#EF4444', '#10B981', '#F59E0B', '#94A3B8', '#818CF8'],
    high: '#EF4444',
    med: '#F59E0B',
    low: '#10B981',
    tokenIn: isDark ? '#60A5FA' : '#3B82F6',
    tokenOut: isDark ? '#A78BFA' : '#8B5CF6',
    grid: isDark ? 'rgba(255, 255, 255, 0.08)' : '#E2E8F0',
    text: isDark ? '#F8FAFC' : '#1E293B',
  };
}

function renderCharts(data) {
  if (!window.Chart) return;
  const p = getThemeChartPalette();
  const isDark = document.documentElement.getAttribute('data-mode') === 'dark';
  const tooltipOpts = {
    backgroundColor: isDark ? '#0F172A' : '#1E293B',
    titleColor: '#F8FAFC',
    bodyColor: '#E2E8F0',
    padding: 10,
    cornerRadius: 8,
    displayColors: true,
    boxPadding: 4,
  };

  // 1. Ingestion Timeline Chart (Smooth gradient area, no vertical grid)
  const timelineCtx = document.getElementById('timelineChart').getContext('2d');
  if (timelineChart) timelineChart.destroy();

  const days = (data.contracts_per_day || []).map((d) => {
    const dt = new Date(d.day + 'T00:00:00');
    return isNaN(dt.getTime()) ? d.day : dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  });
  const dayCounts = (data.contracts_per_day || []).map((d) => parseInt(d.count, 10));

  const grad = timelineCtx.createLinearGradient(0, 0, 0, 260);
  grad.addColorStop(0, isDark ? 'rgba(96, 165, 250, 0.35)' : 'rgba(37, 99, 235, 0.22)');
  grad.addColorStop(1, 'rgba(37, 99, 235, 0.0)');

  timelineChart = new window.Chart(timelineCtx, {
    type: 'line',
    data: {
      labels: days.length > 0 ? days : ['Today'],
      datasets: [
        {
          label: 'Contracts',
          data: dayCounts.length > 0 ? dayCounts : [data.contracts_processed || 1],
          borderColor: p.line,
          backgroundColor: grad,
          borderWidth: 2.5,
          fill: true,
          tension: 0.4,
          pointRadius: 4,
          pointBorderWidth: 2,
          pointBorderColor: isDark ? '#1E293B' : '#FFFFFF',
          pointBackgroundColor: p.line,
          pointHoverRadius: 6,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: { legend: { display: false }, tooltip: tooltipOpts },
      scales: {
        y: {
          beginAtZero: true,
          suggestedMax: Math.max(...dayCounts, 4) + 1,
          border: { display: false },
          ticks: { precision: 0, color: p.text, padding: 8 },
          grid: { color: p.grid, borderDash: [4, 4] },
        },
        x: {
          border: { display: false },
          ticks: { color: p.text, padding: 6 },
          grid: { display: false },
        },
      },
    },
  });

  // 2. Status Distribution Donut Chart (Sleek thin ring + semantic colors)
  const statusCtx = document.getElementById('statusChart').getContext('2d');
  if (statusChart) statusChart.destroy();

  const breakdown = data.status_breakdown || {};
  const statusLabels = Object.keys(breakdown);
  const statusCounts = Object.values(breakdown);
  const semanticColors = {
    approved: '#10B981',
    in_review: '#3B82F6',
    analyzed: '#6366F1',
    escalated: '#F59E0B',
    rejected: '#EF4444',
    failed: '#DC2626',
    processing: '#8B5CF6',
  };
  const donutColors = statusLabels.map((s, idx) => semanticColors[s.toLowerCase()] || p.status[idx % p.status.length]);

  statusChart = new window.Chart(statusCtx, {
    type: 'doughnut',
    data: {
      labels: statusLabels.map((s) => formatClauseTitle(s)),
      datasets: [
        {
          data: statusCounts.length > 0 ? statusCounts : [1],
          backgroundColor: statusCounts.length > 0 ? donutColors : [p.grid],
          borderWidth: 2,
          borderColor: isDark ? '#1E293B' : '#FFFFFF',
          borderRadius: 6,
          spacing: 3,
          hoverOffset: 6,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '68%',
      plugins: {
        tooltip: tooltipOpts,
        legend: {
          position: 'bottom',
          labels: {
            color: p.text,
            usePointStyle: true,
            pointStyle: 'circle',
            padding: 16,
            boxWidth: 8,
            boxHeight: 8,
          },
        },
      },
    },
  });

  // 3. Top Flagged Clauses Horizontal Stacked Bar Chart
  const clauseCtx = document.getElementById('clauseChart').getContext('2d');
  if (clauseChart) clauseChart.destroy();

  const clauses = data.top_flagged_clause_types || [];
  clauseChart = new window.Chart(clauseCtx, {
    type: 'bar',
    data: {
      labels: clauses.map((c) => formatClauseTitle(c.clause_type)),
      datasets: [
        {
          label: 'High Risk',
          data: clauses.map((c) => parseInt(c.high_count || 0, 10)),
          backgroundColor: p.high,
          borderRadius: 5,
          barThickness: 16,
        },
        {
          label: 'Medium Risk',
          data: clauses.map((c) => parseInt(c.medium_count || 0, 10)),
          backgroundColor: p.med,
          borderRadius: 5,
          barThickness: 16,
        },
        {
          label: 'Low Risk',
          data: clauses.map((c) => parseInt(c.low_count || 0, 10)),
          backgroundColor: p.low,
          borderRadius: 5,
          barThickness: 16,
        },
      ],
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        tooltip: tooltipOpts,
        legend: {
          position: 'top',
          align: 'end',
          labels: { color: p.text, usePointStyle: true, pointStyle: 'circle', boxWidth: 8, boxHeight: 8, padding: 14 },
        },
      },
      scales: {
        x: {
          stacked: true,
          beginAtZero: true,
          border: { display: false },
          ticks: { precision: 0, color: p.text },
          grid: { color: p.grid },
        },
        y: {
          stacked: true,
          border: { display: false },
          ticks: { color: p.text, font: { weight: '500' } },
          grid: { display: false },
        },
      },
    },
  });

  // 4. Token Consumption Breakdown Chart (Rounded bars, clean k formatting)
  const tokenCtx = document.getElementById('tokenChart').getContext('2d');
  if (tokenChart) tokenChart.destroy();

  const usage = data.api_usage || [];
  const tokenLabels = usage.length > 0 ? usage.map((u) => u.service.toUpperCase()) : ['LLM'];
  const tokensIn = usage.length > 0 ? usage.map((u) => parseInt(u.tokens_in || 0, 10)) : [0];
  const tokensOut = usage.length > 0 ? usage.map((u) => parseInt(u.tokens_out || 0, 10)) : [0];

  tokenChart = new window.Chart(tokenCtx, {
    type: 'bar',
    data: {
      labels: tokenLabels,
      datasets: [
        {
          label: 'Tokens In (Prompt)',
          data: tokensIn,
          backgroundColor: p.tokenIn,
          borderRadius: 6,
          barPercentage: 0.45,
          categoryPercentage: 0.55,
        },
        {
          label: 'Tokens Out (Output)',
          data: tokensOut,
          backgroundColor: p.tokenOut,
          borderRadius: 6,
          barPercentage: 0.45,
          categoryPercentage: 0.55,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        tooltip: tooltipOpts,
        legend: {
          position: 'top',
          align: 'end',
          labels: { color: p.text, usePointStyle: true, pointStyle: 'circle', boxWidth: 8, boxHeight: 8, padding: 14 },
        },
      },
      scales: {
        y: {
          beginAtZero: true,
          border: { display: false },
          ticks: {
            color: p.text,
            callback: (val) => (val >= 1000 ? `${Math.round(val / 1000)}k` : val),
          },
          grid: { color: p.grid },
        },
        x: {
          border: { display: false },
          ticks: { color: p.text, font: { weight: '600' } },
          grid: { display: false },
        },
      },
    },
  });
}

function formatClauseTitle(type) {
  if (!type) return 'General';
  return type
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

