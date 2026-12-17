/**
 * Auth Module - Role-based access control, token management, and dynamic navbar
 */

export function getToken() {
  if (typeof window !== 'undefined') {
    const urlParam = new URLSearchParams(window.location.search).get('token');
    if (urlParam) {
      localStorage.setItem('token', urlParam);
      return urlParam;
    }
  }
  return localStorage.getItem('token');
}

export function setToken(token) {
  localStorage.setItem('token', token);
}

export function getUser() {
  if (typeof window !== 'undefined') {
    const userParam = new URLSearchParams(window.location.search).get('user');
    if (userParam) {
      try {
        const u = JSON.parse(decodeURIComponent(userParam));
        localStorage.setItem('user', JSON.stringify(u));
        return u;
      } catch {}
    }
  }
  const userStr = localStorage.getItem('user');
  if (!userStr) return null;
  try {
    return JSON.parse(userStr);
  } catch {
    return null;
  }
}

export function setUser(user) {
  localStorage.setItem('user', JSON.stringify(user));
}

export function clearAuth() {
  localStorage.removeItem('token');
  localStorage.removeItem('user');
}

export function isLoggedIn() {
  return !!getToken() && !!getUser();
}

export function logout() {
  clearAuth();
  window.location.href = '/login.html';
}

export function getDefaultRedirectForRole(role) {
  switch (role) {
    case 'partner':
      return '/partner/approvals.html';
    case 'admin':
      return '/admin/analytics.html';
    case 'associate':
    default:
      return '/associate/dashboard.html';
  }
}

export function requireAuth(allowedRoles = []) {
  if (!isLoggedIn()) {
    const returnUrl = encodeURIComponent(window.location.pathname + window.location.search);
    window.location.href = `/login.html?returnUrl=${returnUrl}`;
    return null;
  }

  const user = getUser();
  if (allowedRoles.length > 0 && !allowedRoles.includes(user.role)) {
    // Redirect to permitted default for their role
    window.location.href = getDefaultRedirectForRole(user.role);
    return null;
  }

  return user;
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderNavbarV2(navPlaceholder, activeKey = '') {
  const authenticated = isLoggedIn();
  const user = authenticated ? getUser() : null;
  const role = user ? user.role : 'guest';
  const curPref = (typeof window !== 'undefined' && window.__clausifyGetMode)
    ? window.__clausifyGetMode()
    : (localStorage.getItem('clausify_mode') || 'light');

  const brandLink = authenticated && user ? getDefaultRedirectForRole(role) : '/';
  const roleLabel = role ? role.charAt(0).toUpperCase() + role.slice(1) : '';

  let desktopLinksHtml = '';
  let mobileLinksHtml = '';
  let rightActionsHtml = '';

  if (authenticated && user) {
    const mattersActive = activeKey === 'associate-dashboard' || activeKey === 'associate-review' || activeKey === 'matters';
    const approvalsActive = activeKey === 'partner-approvals' || activeKey === 'approvals';
    const templatesActive = activeKey === 'partner-templates' || activeKey === 'templates';
    const analyticsActive = activeKey === 'admin-analytics' || activeKey === 'analytics';
    const usersActive = activeKey === 'admin-users' || activeKey === 'users';
    const auditActive = activeKey === 'admin-audit' || activeKey === 'audit';
    const adminChildActive = analyticsActive || usersActive || auditActive;

    desktopLinksHtml = `<a class="nav-link ${mattersActive ? 'is-active' : ''}" href="/associate/dashboard.html">Matters</a>`;
    mobileLinksHtml = `<a class="nav-link ${mattersActive ? 'is-active' : ''}" href="/associate/dashboard.html">Matters</a>`;

    if (role === 'partner' || role === 'admin') {
      desktopLinksHtml += `
        <a class="nav-link ${approvalsActive ? 'is-active' : ''}" href="/partner/approvals.html">Approvals</a>
        <a class="nav-link ${templatesActive ? 'is-active' : ''}" href="/partner/templates.html">Playbooks</a>
      `;
      mobileLinksHtml += `
        <a class="nav-link ${approvalsActive ? 'is-active' : ''}" href="/partner/approvals.html">Approvals</a>
        <a class="nav-link ${templatesActive ? 'is-active' : ''}" href="/partner/templates.html">Playbooks</a>
      `;
    }

    if (role === 'admin') {
      desktopLinksHtml += `
        <div class="dropdown">
          <button type="button" class="nav-link ${adminChildActive ? 'is-active' : ''}" data-dropdown-toggle>Admin &#9662;</button>
          <div class="dropdown-menu dropdown-menu-left" role="menu">
            <a class="dropdown-item ${analyticsActive ? 'is-active' : ''}" href="/admin/analytics.html" role="menuitem">Analytics</a>
            <a class="dropdown-item ${usersActive ? 'is-active' : ''}" href="/admin/users.html" role="menuitem">Users</a>
            <a class="dropdown-item ${auditActive ? 'is-active' : ''}" href="/admin/audit.html" role="menuitem">Audit trail</a>
          </div>
        </div>
      `;
      mobileLinksHtml += `
        <a class="nav-link ${analyticsActive ? 'is-active' : ''}" href="/admin/analytics.html">Analytics</a>
        <a class="nav-link ${usersActive ? 'is-active' : ''}" href="/admin/users.html">Users</a>
        <a class="nav-link ${auditActive ? 'is-active' : ''}" href="/admin/audit.html">Audit trail</a>
      `;
    }

    rightActionsHtml = `
      <div class="dropdown">
        <button type="button" class="user-menu-trigger" id="userProfileDropdownBtn" data-dropdown-toggle>
          <span>${escapeHtml(user.name)}</span>
          <span class="user-role-text">${escapeHtml(roleLabel)}</span>
          <span aria-hidden="true">&#9662;</span>
        </button>
        <div class="dropdown-menu" role="menu">
          <div class="dropdown-label">Theme</div>
          <button type="button" class="dropdown-item ${curPref === 'light' ? 'is-active' : ''}" data-set-mode="light" role="menuitem">Light</button>
          <button type="button" class="dropdown-item ${curPref === 'dark' ? 'is-active' : ''}" data-set-mode="dark" role="menuitem">Dark</button>
          <button type="button" class="dropdown-item ${curPref === 'system' ? 'is-active' : ''}" data-set-mode="system" role="menuitem">System</button>
          <div class="dropdown-divider"></div>
          <a class="dropdown-item" href="/demo.html" role="menuitem">Sandbox</a>
          <button type="button" class="dropdown-item dropdown-item-danger" id="logoutBtn" role="menuitem">Sign out</button>
        </div>
      </div>
    `;

    mobileLinksHtml += `
      <div class="dropdown-divider"></div>
      <a class="nav-link" href="/demo.html">Sandbox</a>
      <button type="button" class="nav-link" id="mobileLogoutBtn" style="text-align:left; color:var(--sev-high);">Sign out</button>
    `;
  } else {
    const links = [
      { key: 'public-platform', href: '/', label: 'Platform' },
      { key: 'public-solutions', href: '/solutions.html', label: 'Solutions' },
      { key: 'public-standards', href: '/benchmarks.html', label: 'Standards' },
      { key: 'public-trust', href: '/security.html', label: 'Trust' },
      { key: 'public-sandbox', href: '/demo.html', label: 'Sandbox' },
    ];
    desktopLinksHtml = links
      .map((l) => `<a class="nav-link ${activeKey === l.key ? 'is-active' : ''}" href="${l.href}">${l.label}</a>`)
      .join('');
    mobileLinksHtml = desktopLinksHtml + `
      <div class="dropdown-divider"></div>
      <a class="nav-link" href="/login.html">Sign in</a>
      <a class="btn btn-primary" href="/associate/dashboard.html" style="margin-top:4px;">Launch workspace</a>
    `;
    rightActionsHtml = `
      <a href="/login.html" class="btn btn-ghost btn-sm" id="navAuthBtn">Sign in</a>
      <a href="/associate/dashboard.html" class="btn btn-primary btn-sm" id="navWorkspaceBtn">Launch workspace</a>
    `;
  }

  navPlaceholder.innerHTML = `
    <header class="site-nav">
      <div class="site-nav-inner">
        <div class="nav-left">
          <a class="nav-brand" href="${brandLink}">Clausify</a>
          <nav class="nav-links" aria-label="Primary">${desktopLinksHtml}</nav>
        </div>
        <div class="nav-actions nav-actions-desktop">${rightActionsHtml}</div>
        <button type="button" class="nav-toggle" id="navMobileToggle" aria-label="Menu" aria-expanded="false">&#9776;</button>
      </div>
      <div class="nav-mobile" id="navMobileMenu">${mobileLinksHtml}</div>
    </header>
  `;

  if (window.UI) {
    window.UI.dropdown.init(navPlaceholder);
    window.UI.nav.init();
  }

  navPlaceholder.querySelectorAll('[data-set-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('data-set-mode');
      if (window.__clausifySetMode) window.__clausifySetMode(next);
      navPlaceholder.querySelectorAll('[data-set-mode]').forEach((b) => {
        b.classList.toggle('is-active', b.getAttribute('data-set-mode') === next);
      });
      if (window.UI) window.UI.dropdown.closeAll();
    });
  });

  const logoutBtn = document.getElementById('logoutBtn');
  if (logoutBtn) logoutBtn.addEventListener('click', (e) => { e.preventDefault(); logout(); });
  const mobileLogoutBtn = document.getElementById('mobileLogoutBtn');
  if (mobileLogoutBtn) mobileLogoutBtn.addEventListener('click', (e) => { e.preventDefault(); logout(); });
}

export function renderNavbar(activeKey = '') {
  const navPlaceholder = document.getElementById('navbarPlaceholder');
  if (!navPlaceholder) return;

  if (document.body && document.body.getAttribute('data-shell') === 'v2') {
    renderNavbarV2(navPlaceholder, activeKey);
    return;
}

export default {
  getToken,
  setToken,
  getUser,
  setUser,
  clearAuth,
  isLoggedIn,
  logout,
  requireAuth,
  renderNavbar,
};

