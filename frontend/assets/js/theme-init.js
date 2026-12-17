/* Synchronous theme-mode initializer (loaded in <head> on v2 pages) */
(function () {
  var KEY = 'clausify_mode';
  try {
    var legacyMode = localStorage.getItem('app_mode');
    if (!localStorage.getItem(KEY) && (legacyMode === 'light' || legacyMode === 'dark' || legacyMode === 'system')) {
      localStorage.setItem(KEY, legacyMode);
    }
    localStorage.removeItem('app_theme');
  } catch (e) {}

  function resolveMode(pref) {
    if (pref === 'dark' || pref === 'light') return pref;
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      return 'dark';
    }
    return 'light';
  }

  function applyMode(pref) {
    var mode = resolveMode(pref);
    document.documentElement.setAttribute('data-mode', mode);
    document.documentElement.setAttribute('data-mode-pref', pref || 'light');
  }

  var pref = 'light';
  try {
    pref = localStorage.getItem(KEY) || 'light';
  } catch (e) {}
  applyMode(pref);

  if (window.matchMedia) {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    var onChange = function () {
      var currentPref = 'light';
      try { currentPref = localStorage.getItem(KEY) || 'light'; } catch (e) {}
      if (currentPref === 'system') applyMode('system');
    };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  }

  window.__clausifySetMode = function (nextPref) {
    var valid = nextPref === 'dark' || nextPref === 'system' ? nextPref : 'light';
    try { localStorage.setItem(KEY, valid); } catch (e) {}
    applyMode(valid);
    return valid;
  };

  window.__clausifyGetMode = function () {
    try { return localStorage.getItem(KEY) || 'light'; } catch (e) { return 'light'; }
  };
})();
