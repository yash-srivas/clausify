/**
 * Multi-Theme & Light/Dark Mode Management System
 * Themes supported:
 * 1. claymorphism (Soft 3D & Bubbly, baseline)
 * 2. material-you (Google M3 Dynamic Tonal)
 * 3. neo-brutalism (Bold Black Borders & Hard Pop Shadows)
 * 4. neumorphism (Embossed Dual-Shadow Plastic)
 * 5. glassmorphism (Frosted Glass Acrylic & Ambient Mesh)
 * 6. monochrome (Minimalist Swiss Editorial)
 *
 * Each theme fully supports both Light Mode and Dark Mode.
 */

export const THEMES = [
  { id: 'default', name: 'Normal (No Theme)', icon: 'bi-window', desc: 'Clean flat standard UI', bg: '#2563EB' },
  { id: 'claymorphism', name: 'Claymorphism', icon: 'bi-droplet-half', desc: 'Soft 3D & Bubbly', bg: '#6366F1' },
  { id: 'material-you', name: 'Material You', icon: 'bi-palette2', desc: 'Google M3 Dynamic Tonal', bg: '#6750A4' },
  { id: 'neo-brutalism', name: 'Neo-Brutalism', icon: 'bi-square-fill', desc: 'Bold Borders & Pop Shadows', bg: '#FFE600' },
  { id: 'neumorphism', name: 'Neumorphism', icon: 'bi-circle-half', desc: 'Embossed Dual-Shadow Plastic', bg: '#E0E5EC' },
  { id: 'glassmorphism', name: 'Glassmorphism', icon: 'bi-gem', desc: 'Frosted Glass & Ambient Mesh', bg: '#818CF8' },
  { id: 'monochrome', name: 'Monochrome', icon: 'bi-circle-fill', desc: 'Minimalist Swiss Editorial', bg: '#09090B' },
];

export function getCurrentTheme() {
  if (typeof window === 'undefined') return 'default';
  const param = new URLSearchParams(window.location.search).get('theme');
  if (param && THEMES.some((t) => t.id === param)) {
    localStorage.setItem('app_theme', param);
    return param;
  }
  return localStorage.getItem('app_theme') || 'default';
}

export function getCurrentMode() {
  if (typeof window === 'undefined') return 'light';
  const param = new URLSearchParams(window.location.search).get('mode');
  if (param === 'dark' || param === 'light') {
    localStorage.setItem('app_mode', param);
    return param;
  }
  return localStorage.getItem('app_mode') || 'light';
}

export function applyTheme(themeId) {
  if (!THEMES.some((t) => t.id === themeId)) {
    themeId = 'default';
  }
  document.documentElement.setAttribute('data-theme', themeId);
  localStorage.setItem('app_theme', themeId);

  // Sync URL search params if present so page reloads persist user's manual selection
  if (typeof window !== 'undefined' && window.history && window.history.replaceState) {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('theme')) {
        url.searchParams.set('theme', themeId);
        window.history.replaceState({}, '', url.toString());
      }
    } catch (e) {
      // Ignore URL parsing errors in non-standard environments
    }
  }

  // Sync select dropdown in user profile menu if present
  const userSelect = document.getElementById('userThemeSelect');
  if (userSelect && userSelect.value !== themeId) {
    userSelect.value = themeId;
  }

  // Sync navbar theme button labels if present
  const active = THEMES.find((t) => t.id === themeId);
  if (active) {
    document.querySelectorAll('.nav-theme-current-label, #guestThemeLabel').forEach((el) => {
      el.innerText = active.name;
    });
  }

  // Sync login page theme label if present
  const loginThemeLabel = document.getElementById('loginCurrentThemeName');
  if (loginThemeLabel && active) {
    loginThemeLabel.innerText = active.name;
  }

  // Sync any nav dropdown indicators
  document.querySelectorAll('.nav-theme-opt').forEach((btn) => {
    const isCur = btn.getAttribute('data-theme') === themeId;
    btn.classList.toggle('active', isCur);
  });

  // Dispatch custom event for charts or dynamic widgets
  window.dispatchEvent(new CustomEvent('themechanged', { detail: { theme: themeId, mode: getCurrentMode() } }));
}

export function applyMode(mode) {
  const normalized = mode === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-mode', normalized);
  document.documentElement.setAttribute('data-bs-theme', normalized);
  localStorage.setItem('app_mode', normalized);

  // Sync URL search params if present so page reloads persist user's manual selection
  if (typeof window !== 'undefined' && window.history && window.history.replaceState) {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('mode')) {
        url.searchParams.set('mode', normalized);
        window.history.replaceState({}, '', url.toString());
      }
    } catch (e) {
      // Ignore URL parsing errors in non-standard environments
    }
  }

  // Update navbar mode toggle icon
  const navModeIcon = document.getElementById('navModeIcon');
  if (navModeIcon) {
    if (normalized === 'dark') {
      navModeIcon.className = 'bi bi-sun';
    } else {
      navModeIcon.className = 'bi bi-moon-stars';
    }
  }

  const navModeToggleBtn = document.getElementById('navModeToggleBtn');
  if (navModeToggleBtn) {
    navModeToggleBtn.setAttribute(
      'title',
      normalized === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'
    );
  }

  // Update profile menu mode toggle text
  const menuModeText = document.getElementById('menuModeText');
  if (menuModeText) {
    menuModeText.innerText = normalized === 'dark' ? 'Light Mode' : 'Dark Mode';
  }

  // Update login page mode toggle
  const loginModeIcon = document.getElementById('loginModeIcon');
  const loginModeLabel = document.getElementById('loginModeLabel');
  if (loginModeIcon && loginModeLabel) {
    if (normalized === 'dark') {
      loginModeIcon.className = 'bi bi-sun';
      loginModeLabel.innerText = 'Light Mode';
    } else {
      loginModeIcon.className = 'bi bi-moon-stars';
      loginModeLabel.innerText = 'Dark Mode';
    }
  }

  // Dispatch custom event for charts or dynamic widgets
  window.dispatchEvent(new CustomEvent('modechanged', { detail: { mode: normalized, theme: getCurrentTheme() } }));
}

export function toggleMode() {
  const current = getCurrentMode();
  const next = current === 'dark' ? 'light' : 'dark';
  applyMode(next);
  return next;
}

function syncSelectWrapper(select) {
  const wrapper = select._customSelectWrapper;
  if (!wrapper) return;
  const btnLabel = wrapper.querySelector('.custom-select-label');
  const menu = wrapper.querySelector('.dropdown-menu');
  const selectedOpt = select.options[select.selectedIndex];
  if (btnLabel) {
    btnLabel.textContent = selectedOpt ? selectedOpt.textContent : 'Select...';
  }
  if (menu) {
    menu.innerHTML = '';
    Array.from(select.options).forEach((opt, idx) => {
      const li = document.createElement('li');
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'dropdown-item d-flex align-items-center justify-content-between small';
      if (idx === select.selectedIndex) item.classList.add('active');
      if (opt.disabled) item.disabled = true;
      const span = document.createElement('span');
      span.style.whiteSpace = 'normal';
      span.style.lineHeight = '1.35';
      span.textContent = opt.textContent;
      item.appendChild(span);
      if (idx === select.selectedIndex) {
        const icon = document.createElement('i');
        icon.className = 'bi bi-check2 ms-2 flex-shrink-0';
        item.appendChild(icon);
      }
      item.addEventListener('click', () => {
        select.selectedIndex = idx;
        select.value = opt.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        syncSelectWrapper(select);
      });
      li.appendChild(item);
      menu.appendChild(li);
    });
  }
}

function enhanceSelect(select) {
  if (!select || !select.parentNode || select.dataset.enhanced === 'true' || select.multiple) return;
  select.dataset.enhanced = 'true';

  const wrapper = document.createElement('div');
  wrapper.className = 'dropdown custom-select-dropdown w-100';
  if (select.style.maxWidth) wrapper.style.maxWidth = select.style.maxWidth;

  const isSm = select.classList.contains('form-select-sm');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `form-select text-start d-flex align-items-center justify-content-between ${isSm ? 'form-select-sm' : ''}`;
  btn.setAttribute('data-bs-toggle', 'dropdown');
  btn.setAttribute('aria-expanded', 'false');
  btn.style.backgroundImage = '';

  const label = document.createElement('span');
  label.className = 'custom-select-label text-truncate pe-2';
  btn.appendChild(label);

  const menu = document.createElement('ul');
  menu.className = 'dropdown-menu';
  menu.style.minWidth = '100%';
  menu.style.width = 'max-content';
  menu.style.maxWidth = 'min(480px, 90vw)';
  menu.style.maxHeight = '320px';
  menu.style.overflowY = 'auto';
  menu.style.zIndex = '1080';

  select.parentNode.insertBefore(wrapper, select);
  select.classList.add('d-none');
  wrapper.appendChild(select);
  wrapper.appendChild(btn);
  wrapper.appendChild(menu);

  const bsDropdown = window.bootstrap ? new window.bootstrap.Dropdown(btn, {
    popperConfig: (defaultConfig) => ({ ...defaultConfig, strategy: 'fixed' })
  }) : null;
  if (bsDropdown) {
    btn.removeAttribute('data-bs-toggle');
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      bsDropdown.toggle();
    });
  }

  select._customSelectWrapper = wrapper;
  syncSelectWrapper(select);

  select.addEventListener('change', () => syncSelectWrapper(select));
  const optObserver = new MutationObserver(() => syncSelectWrapper(select));
  optObserver.observe(select, { childList: true, subtree: true, characterData: true });
}

export function initSelectEnhancer() {
  if (typeof document === 'undefined') return;
  document.querySelectorAll('select.form-select').forEach(enhanceSelect);
  const bodyObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      m.addedNodes.forEach((node) => {
        if (node.nodeType !== 1) return;
        if (node.matches && node.matches('select.form-select')) enhanceSelect(node);
        if (node.querySelectorAll) node.querySelectorAll('select.form-select').forEach(enhanceSelect);
      });
    }
  });
  bodyObserver.observe(document.body, { childList: true, subtree: true });
}

export function initThemeSwitcher() {
  // Clean up any residual floating dock widget from past revisions
  document.querySelectorAll('.theme-switcher-dock, #themeSwitcherDock, .theme-popover-menu').forEach((el) => el.remove());

  initSelectEnhancer();

  // Apply current theme and mode
  const initialTheme = getCurrentTheme();
  const initialMode = getCurrentMode();

  applyTheme(initialTheme);
  applyMode(initialMode);

  // Wire up fast mode toggle buttons if present on the page
  const navModeBtn = document.getElementById('navModeToggleBtn');
  if (navModeBtn && !navModeBtn.dataset.bound) {
    navModeBtn.dataset.bound = 'true';
    navModeBtn.addEventListener('click', (e) => {
      e.preventDefault();
      toggleMode();
    });
  }

  const loginModeBtn = document.getElementById('loginModeBtn');
  if (loginModeBtn && !loginModeBtn.dataset.bound) {
    loginModeBtn.dataset.bound = 'true';
    loginModeBtn.addEventListener('click', (e) => {
      e.preventDefault();
      toggleMode();
    });
  }
}

export function openAppearanceModal() {
  let modalEl = document.getElementById('appearanceModal');
  if (!modalEl) {
    modalEl = document.createElement('div');
    modalEl.className = 'modal fade';
    modalEl.id = 'appearanceModal';
    modalEl.tabIndex = -1;
    modalEl.setAttribute('aria-labelledby', 'appearanceModalLabel');
    modalEl.setAttribute('aria-hidden', 'true');
    modalEl.innerHTML = `
      <div class="modal-dialog modal-sm modal-dialog-centered">
        <div class="modal-content">
          <div class="modal-header border-bottom py-2.5 px-3">
            <h6 class="modal-title fw-bold hero-title mb-0" id="appearanceModalLabel">Appearance</h6>
            <button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button>
          </div>
          <div class="modal-body p-3">
            <div class="d-flex justify-content-between align-items-center mb-3 pb-3 border-bottom">
              <span class="small fw-semibold hero-title">Color Mode</span>
              <div class="d-inline-flex align-items-center p-1 rounded-pill" id="appearanceModeSwitch" style="background: rgba(148, 163, 184, 0.16); gap: 2px;">
                <button type="button" class="btn btn-sm border-0 rounded-pill px-3 py-1 fw-semibold appearance-mode-btn d-inline-flex align-items-center gap-1" data-mode="light" style="font-size: 0.75rem; transition: all 0.15s ease;">
                  <i class="bi bi-sun-fill"></i><span>Light</span>
                </button>
                <button type="button" class="btn btn-sm border-0 rounded-pill px-3 py-1 fw-semibold appearance-mode-btn d-inline-flex align-items-center gap-1" data-mode="dark" style="font-size: 0.75rem; transition: all 0.15s ease;">
                  <i class="bi bi-moon-stars-fill"></i><span>Dark</span>
                </button>
              </div>
            </div>

            <div class="d-flex flex-column gap-1" id="appearanceThemeGrid"></div>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(modalEl);

    modalEl.querySelectorAll('.appearance-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        applyMode(btn.getAttribute('data-mode'));
        syncAppearanceModalState();
      });
    });
  }

  const grid = modalEl.querySelector('#appearanceThemeGrid');
  const curTheme = getCurrentTheme();
  grid.innerHTML = THEMES.map((t) => {
    const active = t.id === curTheme;
    return `
      <button type="button" class="btn btn-sm w-100 text-start px-2.5 py-2 rounded-2 d-flex align-items-center justify-content-between border-0 appearance-theme-opt ${active ? 'bg-primary-subtle' : 'bg-transparent'}" data-theme="${t.id}">
        <span class="d-flex align-items-center gap-2">
          <span class="rounded-circle flex-shrink-0" style="width: 12px; height: 12px; background: ${t.bg}; border: 1px solid rgba(0,0,0,0.15);"></span>
          <span class="small fw-medium hero-title">${t.name}</span>
        </span>
        <i class="bi bi-check2 text-primary appearance-check ${active ? '' : 'd-none'}"></i>
      </button>
    `;
  }).join('');

  grid.querySelectorAll('.appearance-theme-opt').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyTheme(btn.getAttribute('data-theme'));
      syncAppearanceModalState();
    });
  });

  syncAppearanceModalState();
  if (window.bootstrap) {
    window.bootstrap.Modal.getOrCreateInstance(modalEl).show();
  }
}

function syncAppearanceModalState() {
  const curTheme = getCurrentTheme();
  const curMode = getCurrentMode();
  document.querySelectorAll('.appearance-theme-opt').forEach((btn) => {
    const active = btn.getAttribute('data-theme') === curTheme;
    btn.classList.toggle('bg-primary-subtle', active);
    btn.classList.toggle('bg-transparent', !active);
    const check = btn.querySelector('.appearance-check');
    if (check) check.classList.toggle('d-none', !active);
  });
  document.querySelectorAll('.appearance-mode-btn').forEach((btn) => {
    const active = btn.getAttribute('data-mode') === curMode;
    if (active) {
      btn.style.background = curMode === 'dark' ? '#334155' : '#FFFFFF';
      btn.style.color = curMode === 'dark' ? '#F8FAFC' : '#0F172A';
      btn.style.boxShadow = '0 1px 3px rgba(0, 0, 0, 0.14)';
    } else {
      btn.style.background = 'transparent';
      btn.style.color = curMode === 'dark' ? '#94A3B8' : '#64748B';
      btn.style.boxShadow = 'none';
    }
  });
}

// Expose globally for inline or navbar handlers
if (typeof window !== 'undefined') {
  window.applyTheme = applyTheme;
  window.getCurrentTheme = getCurrentTheme;
  window.applyMode = applyMode;
  window.getCurrentMode = getCurrentMode;
  window.toggleMode = toggleMode;
  window.openAppearanceModal = openAppearanceModal;
  window.THEMES = THEMES;
}

// Auto-run on DOM load
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initThemeSwitcher());
  } else {
    initThemeSwitcher();
  }
}
