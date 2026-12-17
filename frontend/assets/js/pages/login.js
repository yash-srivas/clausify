/**
 * Login Page Controller
 */
import { api } from '../api.js';
import { setToken, setUser, isLoggedIn, getUser, getDefaultRedirectForRole } from '../auth.js';

function getSafeReturnUrl(raw) {
  if (!raw) return null;
  let decoded = '';
  try {
    decoded = decodeURIComponent(raw).trim();
  } catch {
    return null;
  }
  if (!decoded.startsWith('/') || decoded.startsWith('//') || decoded.startsWith('/\\')) {
    return null;
  }
  try {
    const u = new URL(decoded, window.location.origin);
    if (u.origin !== window.location.origin) return null;
    return u.pathname + u.search + u.hash;
  } catch {
    return null;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const params = new URLSearchParams(window.location.search);
  const safeReturnUrl = getSafeReturnUrl(params.get('returnUrl'));
  if (safeReturnUrl && isLoggedIn()) {
    window.location.replace(safeReturnUrl);
    return;
  }

  const form = document.getElementById('loginForm');
  const emailInput = document.getElementById('emailInput');
  const passwordInput = document.getElementById('passwordInput');
  const submitBtn = document.getElementById('submitBtn');
  const btnSpinner = document.getElementById('btnSpinner');
  const btnText = document.getElementById('btnText');
  const alertBox = document.getElementById('alertBox');
  const demoButtons = document.querySelectorAll('.demo-btn');
  const modeBtn = document.getElementById('loginModeBtn');
  const modeLabel = document.getElementById('loginModeLabel');

  function syncModeLabel() {
    if (!modeLabel) return;
    const cur = document.documentElement.getAttribute('data-mode') || 'light';
    modeLabel.textContent = cur === 'dark' ? 'Light mode' : 'Dark mode';
  }
  syncModeLabel();

  if (modeBtn) {
    modeBtn.addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-mode') || 'light';
      const next = cur === 'dark' ? 'light' : 'dark';
      if (window.__clausifySetMode) window.__clausifySetMode(next);
      syncModeLabel();
    });
  }

  if (isLoggedIn()) {
    const curUser = getUser();
    if (curUser) {
      showAlert(`Signed in as ${curUser.name} (${curUser.role}). Select an account below to switch.`, 'info');
    }
  }

  if (params.get('expired') === '1') {
    showAlert('Your session expired. Sign in again to continue.', 'info');
  }

  demoButtons.forEach((btn) => {
    btn.addEventListener('click', async () => {
      const email = btn.getAttribute('data-email');
      const pass = btn.getAttribute('data-password');
      emailInput.value = email;
      passwordInput.value = pass;
      await performLogin(email, pass);
    });
  });

  function showAlert(message, type = 'error') {
    alertBox.className = `notice ${type === 'error' || type === 'danger' ? 'notice-error' : ''}`;
    alertBox.textContent = message;
    alertBox.classList.remove('hidden');
  }

  function hideAlert() {
    alertBox.classList.add('hidden');
  }

  function setLoading(loading) {
    if (loading) {
      submitBtn.disabled = true;
      submitBtn.classList.add('is-loading');
      btnSpinner.classList.remove('hidden');
      btnText.textContent = 'Signing in...';
    } else {
      submitBtn.disabled = false;
      submitBtn.classList.remove('is-loading');
      btnSpinner.classList.add('hidden');
      btnText.textContent = 'Sign in';
    }
  }

  async function performLogin(email, password) {
    hideAlert();
    setLoading(true);

    try {
      const response = await api.post('/auth/login', { email, password });
      if (response && response.token && response.user) {
        setToken(response.token);
        setUser(response.user);
        const target = safeReturnUrl || getDefaultRedirectForRole(response.user.role);
        window.location.href = target;
      } else {
        showAlert('Invalid server response. Please try again.', 'error');
        setLoading(false);
      }
    } catch (err) {
      showAlert(err.message || 'Sign in failed. Check your email and password.', 'error');
      setLoading(false);
    }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = emailInput.value.trim();
    const password = passwordInput.value;

    if (!email || !password) {
      showAlert('Enter both your email and password.', 'error');
      return;
    }

    await performLogin(email, password);
  });
});
