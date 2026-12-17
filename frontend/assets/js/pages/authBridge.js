/**
 * Auth Bridge Controller
 */
import { setToken, setUser } from '../auth.js';

function getSafeRedirect(raw) {
  if (!raw) return '/associate/dashboard.html';
  let decoded = '';
  try {
    decoded = decodeURIComponent(raw).trim();
  } catch {
    return '/associate/dashboard.html';
  }
  if (!decoded.startsWith('/') || decoded.startsWith('//') || decoded.startsWith('/\\')) {
    return '/associate/dashboard.html';
  }
  try {
    const u = new URL(decoded, window.location.origin);
    if (u.origin !== window.location.origin) return '/associate/dashboard.html';
    return u.pathname + u.search + u.hash;
  } catch {
    return '/associate/dashboard.html';
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token');
  const userStr = params.get('user');
  const redirect = getSafeRedirect(params.get('redirect'));

  const spinner = document.querySelector('#bridgeStatus .spinner');
  const title = document.getElementById('bridgeTitle');
  const desc = document.getElementById('bridgeDesc');
  const backBtn = document.getElementById('bridgeBackBtn');

  function showError(msg) {
    if (spinner) spinner.classList.add('hidden');
    if (title) title.textContent = 'Unable to sign in';
    if (desc) desc.textContent = msg;
    if (backBtn) backBtn.classList.remove('hidden');
  }

  if (!token || !userStr) {
    showError('Missing sign-in parameters.');
    return;
  }

  try {
    const userObj = JSON.parse(decodeURIComponent(userStr));
    if (!userObj || typeof userObj !== 'object') {
      throw new Error('Invalid user payload');
    }
    setToken(token);
    setUser(userObj);
    window.location.replace(redirect);
  } catch {
    showError('The sign-in link is invalid or corrupted.');
  }
});
