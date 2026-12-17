# Clausify Minimalist Redesign — Decisions Log

## 1. Database & Runtime Verification
- **Database Confirmation:** Confirmed via `docker-compose.yml` that `DATABASE_URL` pointing to `legal_risk_analyzer` on port `5433` is the Clausify PostgreSQL (`pgvector/pgvector:pg16`, container `legal_risk_db`) database and not Syncro Timetable's database.
- **Port Isolation:** Clausify backend runs on port `3100` (`PORT=3100`, `CORS_ORIGIN=http://localhost:3100`). Port `3000` (Syncro Timetable) is untouched.

## 2. Design Tokens & Contrast Adjustments (Phase 2)
- **Self-Hosted Font:** `Inter-Variable.woff2` downloaded to `frontend/assets/fonts/Inter-Variable.woff2` and loaded via `@font-face` in `tokens.css`. Permitted by `backend/src/app.js` CSP (`font-src 'self'`).
- **Dark Mode Primary Button:** `#FFFFFF` on `#6366F1` measures `4.47:1` (below WCAG AA 4.5:1). Split `--accent` (`#818CF8` for links/focus rings, `6.59:1` on `--bg`) from `--accent-btn` (`#4F46E5` with `#FFFFFF` foreground, `6.29:1`).
- **Meaningful UI Borders (`--border-strong`):** Adjusted light `--border-strong` to `#8A92A0` (`3.13:1` on `--bg`, `3.00:1` on `--surface`) and dark `--border-strong` to `#626272` (`3.28:1` on `--bg`, `3.14:1` on `--surface`) to meet >= 3:1 UI component contrast.
- **Muted Text (`--text-muted`):** Adjusted light `--text-muted` from `#6B7280` (`4.83:1` / `4.63:1`) to `#5B6270` (`6.13:1` on `--bg`, `5.87:1` on `--surface`) for stronger readability.

## 3. `UI` Primitives API (`frontend/assets/js/ui.js`)
Replaces `bootstrap.Modal`, `bootstrap.Dropdown`, `bootstrap.Collapse`, `bootstrap.Toast`, and `window.alert`/`confirm` across all v2 pages:
- `UI.modal.open(idOrEl)` / `UI.modal.close(idOrEl)`: Opens/closes `.modal-backdrop` with focus trap, focus restoration, `Escape` key dismissal, and scrollbar-compensated scroll lock.
- `UI.drawer.open(idOrEl)` / `UI.drawer.close(idOrEl)`: Same overlay lifecycle for `.modal-backdrop.is-drawer`.
- `UI.confirm({ title, message, confirmText, cancelText, danger })`: Returns `Promise<boolean>` using an accessible confirmation dialog.
- `UI.toast.show(message, type)`: Renders bottom-center `aria-live="polite"` toast (`type`: `'info' | 'success' | 'error'`), HTML-escaped, auto-dismissed after 4s.
- `UI.dropdown.init(root)` / `UI.dropdown.closeAll(except)`: Click + `ArrowUp`/`ArrowDown`/`Escape` + outside-click handling.
- `UI.tabs.init(root, onChange)`: ARIA `tablist`/`tab` with `ArrowLeft`/`ArrowRight` navigation.
- `UI.accordion.init(root)`: Accessible `aria-expanded` / `aria-controls` toggle.
- `UI.nav.init()`: Mobile hamburger drawer toggle (`#navMobileToggle` / `#navMobileMenu`).
- `UI.chartTheme()`: Reads active light/dark CSS variables for Chart.js.
- `UI.escapeHtml(str)`: Escapes HTML special characters.
- `UI.errorBoundary(errMsg)`: Global fallback UI with Reload button on uncaught fatal errors.

## 4. Phase 3–5 Judgment Calls
- **Self-Hosted Chart.js:** Downloaded `chart.umd.min.js` (v4.4.3) to `frontend/assets/vendor/chart.min.js` instead of loading from `cdn.jsdelivr.net` to satisfy the no-CDN rule.
- **Table Dropdown Positioning:** In `ui.js`, dropdown menus inside `.table-wrap` use `position: fixed` anchored via `getBoundingClientRect()` so `overflow-x: auto` on mobile/narrow viewports never clips the `...` action menu on `admin/users.html`.
- **Sandbox (`demo.html`) Aliases & Custom Text:** Aliased `data_protection` -> `data_privacy`, `intellectual_property` -> `ip_ownership`, and `auto_renewal` -> `termination` so legacy query parameters work cleanly. Editing `#clauseInput` away from the preset displays an inline notice (`"Custom text isn't analyzed in the sandbox. Sign in to analyze your own contracts."`) rather than simulating a fake client-side analyzer.
- **Styleguide Removal:** Removed `frontend/styleguide.html` and `frontend/assets/js/pages/styleguide.js` during Phase 5 cleanup after verifying all primitives.
- **Escalated Approvals Modal:** Did not hand-insert an escalated contract into PostgreSQL (per hard safety rule). `partner/approvals.html` and `#decisionModal` were verified via Playwright for load, layout, and 0 console errors; live OTP signing flow remains unchanged in `reviewSigning.js`.

