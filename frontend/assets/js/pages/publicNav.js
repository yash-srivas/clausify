import { renderNavbar } from '../auth.js';

document.addEventListener('DOMContentLoaded', () => {
  const key = document.body.getAttribute('data-nav-key') || 'public-platform';
  renderNavbar(key);
});
