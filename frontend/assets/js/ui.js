/* Clausify Minimalist UI Primitives JS (no Bootstrap dependency) */
(function (global) {
  'use strict';

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /* Scroll lock without layout shift */
  var lockCount = 0;
  function lockScroll() {
    if (lockCount === 0) {
      var sw = window.innerWidth - document.documentElement.clientWidth;
      if (sw > 0) document.body.style.paddingRight = sw + 'px';
      document.body.style.overflow = 'hidden';
    }
    lockCount++;
  }
  function unlockScroll() {
    lockCount = Math.max(0, lockCount - 1);
    if (lockCount === 0) {
      document.body.style.overflow = '';
      document.body.style.paddingRight = '';
    }
  }

  /* Focus trap helper */
  var FOCUSABLE = 'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
  function getFocusable(container) {
    return Array.prototype.slice.call(container.querySelectorAll(FOCUSABLE)).filter(function (el) {
      return el.offsetParent !== null || el.getClientRects().length > 0;
    });
  }

  /* Modal & Drawer */
  var modalStack = [];

  function resolveBackdrop(target) {
    var el = typeof target === 'string' ? document.getElementById(target) : target;
    if (!el) return null;
    if (el.classList.contains('modal-backdrop')) return el;
    var parent = el.closest('.modal-backdrop');
    return parent || el;
  }

  function openOverlay(target) {
    var backdrop = resolveBackdrop(target);
    if (!backdrop) return null;
    if (backdrop.classList.contains('is-open')) return backdrop;

    var prevFocus = document.activeElement;
    backdrop.classList.add('is-open');
    backdrop.setAttribute('aria-hidden', 'false');
    lockScroll();

    var dialogEl = backdrop.querySelector('.modal, .drawer') || backdrop;
    if (!dialogEl.hasAttribute('tabindex')) dialogEl.setAttribute('tabindex', '-1');

    var entry = { backdrop: backdrop, dialogEl: dialogEl, prevFocus: prevFocus };
    modalStack.push(entry);

    setTimeout(function () {
      var focusables = getFocusable(dialogEl);
      if (focusables.length > 0) focusables[0].focus();
      else dialogEl.focus();
    }, 10);

    return backdrop;
  }

  function closeOverlay(target) {
    var backdrop = target ? resolveBackdrop(target) : (modalStack.length ? modalStack[modalStack.length - 1].backdrop : null);
    if (!backdrop || !backdrop.classList.contains('is-open')) return;

    backdrop.classList.remove('is-open');
    backdrop.setAttribute('aria-hidden', 'true');
    unlockScroll();

    for (var i = modalStack.length - 1; i >= 0; i--) {
      if (modalStack[i].backdrop === backdrop) {
        var prev = modalStack[i].prevFocus;
        modalStack.splice(i, 1);
        if (prev && typeof prev.focus === 'function') {
          try { prev.focus(); } catch (e) {}
        }
        break;
      }
    }
  }

  document.addEventListener('keydown', function (e) {
    if (!modalStack.length) return;
    var top = modalStack[modalStack.length - 1];
    if (e.key === 'Escape') {
      e.preventDefault();
      closeOverlay(top.backdrop);
      return;
    }
    if (e.key === 'Tab') {
      var focusables = getFocusable(top.dialogEl);
      if (!focusables.length) {
        e.preventDefault();
        return;
      }
      var first = focusables[0];
      var last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  document.addEventListener('click', function (e) {
    var closeBtn = e.target.closest('[data-modal-close], [data-drawer-close]');
    if (closeBtn) {
      var bd = closeBtn.closest('.modal-backdrop');
      if (bd) closeOverlay(bd);
      return;
    }
    var openBtn = e.target.closest('[data-modal-open], [data-drawer-open]');
    if (openBtn) {
      var id = openBtn.getAttribute('data-modal-open') || openBtn.getAttribute('data-drawer-open');
      if (id) openOverlay(id);
      return;
    }
    if (e.target.classList && e.target.classList.contains('modal-backdrop') && e.target.getAttribute('data-static') !== 'true') {
      closeOverlay(e.target);
    }
  });

  function confirmDialog(opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var id = 'cl-confirm-backdrop';
      var existing = document.getElementById(id);
      if (existing) existing.remove();

      var bd = document.createElement('div');
      bd.id = id;
      bd.className = 'modal-backdrop';
      bd.setAttribute('role', 'dialog');
      bd.setAttribute('aria-modal', 'true');
      bd.setAttribute('aria-labelledby', 'cl-confirm-title');
      bd.innerHTML =
        '<div class="modal modal-sm">' +
        '  <div class="modal-header">' +
        '    <h2 class="modal-title" id="cl-confirm-title">' + escapeHtml(opts.title || 'Confirm') + '</h2>' +
        '    <button type="button" class="modal-close" data-confirm-cancel aria-label="Close">&times;</button>' +
        '  </div>' +
        '  <div class="modal-body"><p class="text-muted">' + escapeHtml(opts.message || 'Are you sure?') + '</p></div>' +
        '  <div class="modal-footer">' +
        '    <button type="button" class="btn btn-secondary" data-confirm-cancel>' + escapeHtml(opts.cancelText || 'Cancel') + '</button>' +
        '    <button type="button" class="btn ' + (opts.danger ? 'btn-danger-solid' : 'btn-primary') + '" data-confirm-ok>' + escapeHtml(opts.confirmText || 'Confirm') + '</button>' +
        '  </div>' +
        '</div>';
      document.body.appendChild(bd);

      function finish(val) {
        closeOverlay(bd);
        bd.remove();
        resolve(val);
      }

      bd.querySelectorAll('[data-confirm-cancel]').forEach(function (b) {
        b.addEventListener('click', function () { finish(false); });
      });
      bd.querySelector('[data-confirm-ok]').addEventListener('click', function () { finish(true); });
      bd.addEventListener('click', function (e) {
        if (e.target === bd) finish(false);
      });
      openOverlay(bd);
    });
  }

  /* Toast */
  function ensureToastRegion() {
    var region = document.getElementById('toastContainer');
    if (!region) {
      region = document.createElement('div');
      region.id = 'toastContainer';
      region.className = 'toast-region';
      region.setAttribute('aria-live', 'polite');
      region.setAttribute('aria-atomic', 'true');
      document.body.appendChild(region);
    } else if (!region.classList.contains('toast-region')) {
      region.className = 'toast-region';
      region.setAttribute('aria-live', 'polite');
      region.setAttribute('aria-atomic', 'true');
    }
    return region;
  }

  function showToast(message, type) {
    var region = ensureToastRegion();
    var toast = document.createElement('div');
    var dotClass = type === 'success' || type === 'ok' ? 'dot-ok' : (type === 'error' || type === 'err' ? 'dot-down' : '');
    toast.className = 'toast';
    toast.setAttribute('role', 'status');
    toast.innerHTML =
      (dotClass ? '<span class="dot ' + dotClass + '" aria-hidden="true"></span>' : '') +
      '<span>' + escapeHtml(message) + '</span>' +
      '<button type="button" class="toast-close" aria-label="Dismiss">&times;</button>';

    var timer = setTimeout(dismiss, 4000);
    function dismiss() {
      clearTimeout(timer);
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }
    toast.querySelector('.toast-close').addEventListener('click', dismiss);
    region.appendChild(toast);
  }

  /* Dropdowns */
  function closeAllDropdowns(except) {
    document.querySelectorAll('.dropdown-menu.is-open').forEach(function (menu) {
      if (except && menu === except) return;
      menu.classList.remove('is-open');
      var wrap = menu.closest('.dropdown');
      var trigger = wrap ? wrap.querySelector('[data-dropdown-toggle]') : null;
      if (trigger) trigger.setAttribute('aria-expanded', 'false');
    });
  }

  function initDropdowns(root) {
    var scope = root || document;
    scope.querySelectorAll('[data-dropdown-toggle]').forEach(function (trigger) {
      if (trigger.dataset.clDropdownBound) return;
      trigger.dataset.clDropdownBound = '1';
      trigger.setAttribute('aria-haspopup', 'menu');
      trigger.setAttribute('aria-expanded', 'false');

      trigger.addEventListener('click', function (e) {
        e.stopPropagation();
        var wrap = trigger.closest('.dropdown');
        var menu = wrap ? wrap.querySelector('.dropdown-menu') : null;
        if (!menu) return;
        var willOpen = !menu.classList.contains('is-open');
        closeAllDropdowns(menu);
        menu.classList.toggle('is-open', willOpen);
        trigger.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
        if (willOpen && trigger.closest('.table-wrap')) {
          var rect = trigger.getBoundingClientRect();
          menu.style.position = 'fixed';
          menu.style.top = (rect.bottom + 4) + 'px';
          menu.style.right = Math.max(8, window.innerWidth - rect.right) + 'px';
          menu.style.left = 'auto';
        }
        if (willOpen) {
          var firstItem = menu.querySelector('.dropdown-item:not([disabled])');
          if (firstItem) firstItem.focus();
        }
      });

      var wrap = trigger.closest('.dropdown');
      var menu = wrap ? wrap.querySelector('.dropdown-menu') : null;
      if (menu) {
        menu.addEventListener('keydown', function (e) {
          var items = Array.prototype.slice.call(menu.querySelectorAll('.dropdown-item:not([disabled])'));
          var idx = items.indexOf(document.activeElement);
          if (e.key === 'Escape') {
            e.preventDefault();
            closeAllDropdowns();
            trigger.focus();
          } else if (e.key === 'ArrowDown' && items.length) {
            e.preventDefault();
            items[(idx + 1) % items.length].focus();
          } else if (e.key === 'ArrowUp' && items.length) {
            e.preventDefault();
            items[(idx - 1 + items.length) % items.length].focus();
          }
        });
      }
    });
  }

  document.addEventListener('click', function (e) {
    if (!e.target.closest('.dropdown')) closeAllDropdowns();
  });

  /* Tabs */
  function initTabs(root, onChange) {
    var scope = root || document;
    scope.querySelectorAll('[data-tabs]').forEach(function (tablist) {
      if (tablist.dataset.clTabsBound) return;
      tablist.dataset.clTabsBound = '1';
      tablist.setAttribute('role', 'tablist');
      var tabs = Array.prototype.slice.call(tablist.querySelectorAll('[role="tab"], .tab, .segmented-btn'));

      function activate(tab) {
        tabs.forEach(function (t) {
          var active = t === tab;
          t.classList.toggle('is-active', active);
          t.setAttribute('aria-selected', active ? 'true' : 'false');
          var targetId = t.getAttribute('aria-controls') || t.getAttribute('data-tab-target');
          if (targetId) {
            var panel = document.getElementById(targetId);
            if (panel) panel.hidden = !active;
          }
        });
        if (typeof onChange === 'function') onChange(tab);
      }

      tabs.forEach(function (t, i) {
        t.setAttribute('role', 'tab');
        t.addEventListener('click', function () { activate(t); });
        t.addEventListener('keydown', function (e) {
          if (e.key === 'ArrowRight') {
            e.preventDefault();
            var next = tabs[(i + 1) % tabs.length];
            next.focus();
            activate(next);
          } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            var prev = tabs[(i - 1 + tabs.length) % tabs.length];
            prev.focus();
            activate(prev);
          }
        });
      });
    });
  }

  /* Accordions */
  function initAccordions(root) {
    var scope = root || document;
    scope.querySelectorAll('.accordion-trigger').forEach(function (btn) {
      if (btn.dataset.clAccBound) return;
      btn.dataset.clAccBound = '1';
      btn.addEventListener('click', function () {
        var expanded = btn.getAttribute('aria-expanded') === 'true';
        var panelId = btn.getAttribute('aria-controls');
        var panel = panelId ? document.getElementById(panelId) : btn.parentElement.nextElementSibling;
        var parentAcc = btn.closest('.accordion[data-single="true"]');
        if (parentAcc && !expanded) {
          parentAcc.querySelectorAll('.accordion-trigger[aria-expanded="true"]').forEach(function (other) {
            other.setAttribute('aria-expanded', 'false');
            var op = other.getAttribute('aria-controls');
            var opEl = op ? document.getElementById(op) : other.parentElement.nextElementSibling;
            if (opEl) opEl.hidden = true;
          });
        }
        btn.setAttribute('aria-expanded', expanded ? 'false' : 'true');
        if (panel) panel.hidden = expanded;
      });
    });
  }

  /* Mobile Nav */
  function initNav() {
    var toggle = document.getElementById('navMobileToggle');
    var menu = document.getElementById('navMobileMenu');
    if (!toggle || !menu || toggle.dataset.clNavBound) return;
    toggle.dataset.clNavBound = '1';
    toggle.addEventListener('click', function () {
      var open = menu.classList.toggle('is-open');
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
  }

  /* Chart Theme Helper */
  function getChartTheme() {
    var cs = getComputedStyle(document.documentElement);
    return {
      text: cs.getPropertyValue('--text').trim() || '#111827',
      muted: cs.getPropertyValue('--text-muted').trim() || '#5B6270',
      border: cs.getPropertyValue('--border').trim() || '#E5E7EB',
      accent: cs.getPropertyValue('--accent').trim() || '#4F46E5',
      high: cs.getPropertyValue('--sev-high').trim() || '#DC2626',
      med: cs.getPropertyValue('--sev-med').trim() || '#B45309',
      low: cs.getPropertyValue('--sev-low').trim() || '#15803D',
      neutral: '#9CA3AF',
    };
  }

  /* Global Error Boundary */
  function renderErrorBoundary(errMsg) {
    if (document.getElementById('cl-error-boundary')) return;
    var main = document.querySelector('main') || document.body;
    var box = document.createElement('div');
    box.id = 'cl-error-boundary';
    box.className = 'error-boundary';
    box.setAttribute('role', 'alert');
    box.innerHTML =
      '<h2 class="h2">Something went wrong</h2>' +
      '<p class="text-muted">An unexpected error occurred while rendering this page.</p>' +
      '<button type="button" class="btn btn-primary" id="cl-reload-btn">Reload page</button>';
    main.innerHTML = '';
    main.appendChild(box);
    var btn = document.getElementById('cl-reload-btn');
    if (btn) btn.addEventListener('click', function () { window.location.reload(); });
    if (errMsg) console.error('[ErrorBoundary]', errMsg);
  }

  window.addEventListener('error', function (e) {
    if (!e || !e.message || e.message.indexOf('ResizeObserver') !== -1) return;
    if (document.body && document.body.getAttribute('data-shell') === 'v2') {
      // Only replace page if main content is empty or fatal script error occurred
      var main = document.querySelector('main');
      if (main && main.children.length === 0) {
        renderErrorBoundary(e.message);
      }
    }
  });

  window.addEventListener('unhandledrejection', function (e) {
    var msg = e && e.reason ? (e.reason.message || String(e.reason)) : 'Unhandled promise rejection';
    console.error('[UnhandledRejection]', msg);
  });

  document.addEventListener('DOMContentLoaded', function () {
    initDropdowns();
    initTabs();
    initAccordions();
    initNav();
  });

  global.UI = {
    escapeHtml: escapeHtml,
    modal: { open: openOverlay, close: closeOverlay },
    drawer: { open: openOverlay, close: closeOverlay },
    confirm: confirmDialog,
    toast: { show: showToast },
    dropdown: { init: initDropdowns, closeAll: closeAllDropdowns },
    tabs: { init: initTabs },
    accordion: { init: initAccordions },
    nav: { init: initNav },
    chartTheme: getChartTheme,
    errorBoundary: renderErrorBoundary,
  };
})(window);
