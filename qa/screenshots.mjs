import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs() {
  const args = process.argv.slice(2);
  let label = 'before';
  let baseUrl = process.env.BASE_URL || 'http://localhost:3000';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--label' && args[i + 1]) label = args[++i];
    if (args[i] === '--base-url' && args[i + 1]) baseUrl = args[++i];
  }
  if (!['before', 'after'].includes(label)) {
    throw new Error(`Invalid --label "${label}". Expected "before" or "after".`);
  }
  return { label, baseUrl: baseUrl.replace(/\/$/, '') };
}

const VIEWPORTS = [
  { name: '1440x900', width: 1440, height: 900 },
  { name: '390x844', width: 390, height: 844 },
];
const THEMES = ['light', 'dark'];

async function waitForPageReady(page) {
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  // Wait for common spinners/skeletons to disappear if present
  await page
    .waitForFunction(() => {
      const spinners = document.querySelectorAll('.spinner-border, .skeleton-row, [data-loading="true"]');
      for (const el of spinners) {
        const style = window.getComputedStyle(el);
        if (style.display !== 'none' && style.visibility !== 'hidden' && el.offsetParent !== null) {
          return false;
        }
      }
      return true;
    }, { timeout: 8000 })
    .catch(() => {});
  await page.waitForTimeout(350);
}

async function loginRole(browser, baseUrl, email, password) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  try {
    await page.goto(`${baseUrl}/login.html`, { waitUntil: 'networkidle', timeout: 15000 });
    await page.fill('#emailInput', email);
    await page.fill('#passwordInput', password);
    await Promise.all([
      page.waitForURL((url) => !url.pathname.endsWith('/login.html'), { timeout: 15000 }),
      page.click('#submitBtn'),
    ]);
    await waitForPageReady(page);
    const state = await context.storageState();
    return state;
  } finally {
    await context.close();
  }
}

async function captureShot(page, outPath, label, reportEntry) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  await page.screenshot({ path: outPath, fullPage: true });
  if (label === 'after' && reportEntry) {
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
    }));
    reportEntry.horizontalOverflow = overflow;
  }
}

async function run() {
  const { label, baseUrl } = parseArgs();
  const shotsRoot = path.join(__dirname, 'shots', label);
  fs.mkdirSync(shotsRoot, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  const consoleReport = [];
  const capturedFiles = [];

  try {
    // Authenticate all 3 roles via real login form
    const roleStates = {};
    for (const [role, email] of [
      ['associate', 'associate@demo.com'],
      ['partner', 'partner@demo.com'],
      ['admin', 'admin@demo.com'],
    ]) {
      try {
        console.log(`Logging in as ${role} (${email})...`);
        roleStates[role] = await loginRole(browser, baseUrl, email, 'Demo@123');
      } catch (err) {
        console.error(`Failed to login as ${role}: ${err.message}`);
      }
    }

    const publicPages = [
      { name: 'landing', url: `${baseUrl}/` },
      { name: 'solutions', url: `${baseUrl}/solutions.html` },
      { name: 'benchmarks', url: `${baseUrl}/benchmarks.html` },
      { name: 'security', url: `${baseUrl}/security.html` },
      { name: 'demo', url: `${baseUrl}/demo.html` },
      { name: 'verify', url: `${baseUrl}/verify.html` },
      { name: 'login', url: `${baseUrl}/login.html` },
      { name: '404', url: `${baseUrl}/nonexistent-404-page.html` },
    ];

    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        // 1. Public pages
        {
          const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
          await context.addInitScript(
            ({ t, lbl }) => {
              localStorage.setItem('app_mode', t);
              localStorage.setItem('clausify_mode', t);
              if (lbl === 'before') localStorage.setItem('app_theme', 'claymorphism');
            },
            { t: theme, lbl: label }
          );
          const page = await context.newPage();

          for (const p of publicPages) {
            const entry = { page: p.name, theme, viewport: vp.name, consoleErrors: [], failedRequests: [] };
            const onConsole = (msg) => {
              if (msg.type() === 'error') entry.consoleErrors.push(msg.text());
            };
            const onPageError = (err) => entry.consoleErrors.push(err.message);
            const onReqFailed = (req) =>
              entry.failedRequests.push({ url: req.url(), failure: req.failure()?.errorText || 'failed' });
            page.on('console', onConsole);
            page.on('pageerror', onPageError);
            page.on('requestfailed', onReqFailed);

            try {
              await page.goto(p.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
              await waitForPageReady(page);
              const outPath = path.join(shotsRoot, theme, vp.name, `${p.name}.png`);
              await captureShot(page, outPath, label, entry);
              capturedFiles.push(outPath);
              console.log(`Captured ${theme}/${vp.name}/${p.name}.png`);
            } catch (err) {
              console.error(`Error on ${p.name} (${theme}/${vp.name}): ${err.message}`);
              entry.loadError = err.message;
            } finally {
              page.off('console', onConsole);
              page.off('pageerror', onPageError);
              page.off('requestfailed', onReqFailed);
              if (label === 'after') consoleReport.push(entry);
            }
          }
          await context.close();
        }

        // 2. Associate pages
        if (roleStates.associate) {
          const context = await browser.newContext({
            viewport: { width: vp.width, height: vp.height },
            storageState: roleStates.associate,
          });
          await context.addInitScript(
            ({ t, lbl }) => {
              localStorage.setItem('app_mode', t);
              localStorage.setItem('clausify_mode', t);
              if (lbl === 'before') localStorage.setItem('app_theme', 'claymorphism');
            },
            { t: theme, lbl: label }
          );
          const page = await context.newPage();

          // Dashboard
          const dashEntry = { page: 'associate_dashboard', theme, viewport: vp.name, consoleErrors: [], failedRequests: [] };
          let firstReviewHref = null;
          try {
            page.on('console', (m) => m.type() === 'error' && dashEntry.consoleErrors.push(m.text()));
            await page.goto(`${baseUrl}/associate/dashboard.html`, { waitUntil: 'domcontentloaded', timeout: 15000 });
            await waitForPageReady(page);
            const outPath = path.join(shotsRoot, theme, vp.name, 'associate_dashboard.png');
            await captureShot(page, outPath, label, dashEntry);
            capturedFiles.push(outPath);
            console.log(`Captured ${theme}/${vp.name}/associate_dashboard.png`);
            firstReviewHref = await page
              .locator('a[href*="review.html"]')
              .first()
              .getAttribute('href')
              .catch(() => null);
          } catch (err) {
            console.error(`Error on associate_dashboard (${theme}/${vp.name}): ${err.message}`);
            dashEntry.loadError = err.message;
          }
          if (label === 'after') consoleReport.push(dashEntry);

          // Review workspace
          if (firstReviewHref) {
            const revEntry = { page: 'associate_review', theme, viewport: vp.name, consoleErrors: [], failedRequests: [] };
            try {
              const reviewUrl = firstReviewHref.startsWith('http') ? firstReviewHref : `${baseUrl}${firstReviewHref.startsWith('/') ? '' : '/associate/'}${firstReviewHref}`;
              await page.goto(reviewUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
              await waitForPageReady(page);
              const outPath = path.join(shotsRoot, theme, vp.name, 'associate_review.png');
              await captureShot(page, outPath, label, revEntry);
              capturedFiles.push(outPath);
              console.log(`Captured ${theme}/${vp.name}/associate_review.png`);
            } catch (err) {
              console.error(`Error on associate_review (${theme}/${vp.name}): ${err.message}`);
              revEntry.loadError = err.message;
            }
            if (label === 'after') consoleReport.push(revEntry);
          }
          await context.close();
        }

        // 3. Partner pages
        if (roleStates.partner) {
          const context = await browser.newContext({
            viewport: { width: vp.width, height: vp.height },
            storageState: roleStates.partner,
          });
          await context.addInitScript(
            ({ t, lbl }) => {
              localStorage.setItem('app_mode', t);
              localStorage.setItem('clausify_mode', t);
              if (lbl === 'before') localStorage.setItem('app_theme', 'claymorphism');
            },
            { t: theme, lbl: label }
          );
          const page = await context.newPage();

          // Approvals
          const appEntry = { page: 'partner_approvals', theme, viewport: vp.name, consoleErrors: [], failedRequests: [] };
          try {
            await page.goto(`${baseUrl}/partner/approvals.html`, { waitUntil: 'domcontentloaded', timeout: 15000 });
            await waitForPageReady(page);
            const outPath = path.join(shotsRoot, theme, vp.name, 'partner_approvals.png');
            await captureShot(page, outPath, label, appEntry);
            capturedFiles.push(outPath);
            console.log(`Captured ${theme}/${vp.name}/partner_approvals.png`);

            // Open decision modal if an escalated contract exists
            const reviewBtn = page.locator('.review-btn').first();
            if ((await reviewBtn.count()) > 0) {
              await reviewBtn.click();
              await page.waitForTimeout(450);
              const modalOut = path.join(shotsRoot, theme, vp.name, 'partner_approvals_modal.png');
              await captureShot(page, modalOut, label, null);
              capturedFiles.push(modalOut);
              console.log(`Captured ${theme}/${vp.name}/partner_approvals_modal.png`);
            }
          } catch (err) {
            console.error(`Error on partner_approvals (${theme}/${vp.name}): ${err.message}`);
            appEntry.loadError = err.message;
          }
          if (label === 'after') consoleReport.push(appEntry);

          // Templates / Playbooks
          const tplEntry = { page: 'partner_templates', theme, viewport: vp.name, consoleErrors: [], failedRequests: [] };
          try {
            await page.goto(`${baseUrl}/partner/templates.html`, { waitUntil: 'domcontentloaded', timeout: 15000 });
            await waitForPageReady(page);
            const outPath = path.join(shotsRoot, theme, vp.name, 'partner_templates.png');
            await captureShot(page, outPath, label, tplEntry);
            capturedFiles.push(outPath);
            console.log(`Captured ${theme}/${vp.name}/partner_templates.png`);

            const newBtn = page.locator('[data-bs-target="#createTemplateModal"], [data-modal-open="createTemplateModal"], #newPlaybookBtn').first();
            if ((await newBtn.count()) > 0) {
              await newBtn.click();
              await page.waitForTimeout(350);
              const modalOut = path.join(shotsRoot, theme, vp.name, 'partner_templates_modal.png');
              await captureShot(page, modalOut, label, null);
              capturedFiles.push(modalOut);
              console.log(`Captured ${theme}/${vp.name}/partner_templates_modal.png`);
            }
          } catch (err) {
            console.error(`Error on partner_templates (${theme}/${vp.name}): ${err.message}`);
            tplEntry.loadError = err.message;
          }
          if (label === 'after') consoleReport.push(tplEntry);
          await context.close();
        }

        // 4. Admin pages
        if (roleStates.admin) {
          const context = await browser.newContext({
            viewport: { width: vp.width, height: vp.height },
            storageState: roleStates.admin,
          });
          await context.addInitScript(
            ({ t, lbl }) => {
              localStorage.setItem('app_mode', t);
              localStorage.setItem('clausify_mode', t);
              if (lbl === 'before') localStorage.setItem('app_theme', 'claymorphism');
            },
            { t: theme, lbl: label }
          );
          const page = await context.newPage();

          // Analytics
          const anaEntry = { page: 'admin_analytics', theme, viewport: vp.name, consoleErrors: [], failedRequests: [] };
          try {
            await page.goto(`${baseUrl}/admin/analytics.html`, { waitUntil: 'domcontentloaded', timeout: 15000 });
            await waitForPageReady(page);
            const outPath = path.join(shotsRoot, theme, vp.name, 'admin_analytics.png');
            await captureShot(page, outPath, label, anaEntry);
            capturedFiles.push(outPath);
            console.log(`Captured ${theme}/${vp.name}/admin_analytics.png`);
          } catch (err) {
            console.error(`Error on admin_analytics (${theme}/${vp.name}): ${err.message}`);
            anaEntry.loadError = err.message;
          }
          if (label === 'after') consoleReport.push(anaEntry);

          // Users
          const usrEntry = { page: 'admin_users', theme, viewport: vp.name, consoleErrors: [], failedRequests: [] };
          try {
            await page.goto(`${baseUrl}/admin/users.html`, { waitUntil: 'domcontentloaded', timeout: 15000 });
            await waitForPageReady(page);
            const outPath = path.join(shotsRoot, theme, vp.name, 'admin_users.png');
            await captureShot(page, outPath, label, usrEntry);
            capturedFiles.push(outPath);
            console.log(`Captured ${theme}/${vp.name}/admin_users.png`);

            const addUserBtn = page.locator('[data-bs-target="#userModal"], [data-modal-open="userModal"], #addUserBtn').first();
            if ((await addUserBtn.count()) > 0) {
              await addUserBtn.click();
              await page.waitForTimeout(350);
              const modalOut = path.join(shotsRoot, theme, vp.name, 'admin_users_modal.png');
              await captureShot(page, modalOut, label, null);
              capturedFiles.push(modalOut);
              console.log(`Captured ${theme}/${vp.name}/admin_users_modal.png`);
            }
          } catch (err) {
            console.error(`Error on admin_users (${theme}/${vp.name}): ${err.message}`);
            usrEntry.loadError = err.message;
          }
          if (label === 'after') consoleReport.push(usrEntry);

          // Audit
          const audEntry = { page: 'admin_audit', theme, viewport: vp.name, consoleErrors: [], failedRequests: [] };
          try {
            await page.goto(`${baseUrl}/admin/audit.html`, { waitUntil: 'domcontentloaded', timeout: 15000 });
            await waitForPageReady(page);
            const outPath = path.join(shotsRoot, theme, vp.name, 'admin_audit.png');
            await captureShot(page, outPath, label, audEntry);
            capturedFiles.push(outPath);
            console.log(`Captured ${theme}/${vp.name}/admin_audit.png`);

            const inspectBtn = page.locator('.inspect-btn').first();
            if ((await inspectBtn.count()) > 0) {
              await inspectBtn.click();
              await page.waitForTimeout(350);
              const modalOut = path.join(shotsRoot, theme, vp.name, 'admin_audit_modal.png');
              await captureShot(page, modalOut, label, null);
              capturedFiles.push(modalOut);
              console.log(`Captured ${theme}/${vp.name}/admin_audit_modal.png`);
            }
          } catch (err) {
            console.error(`Error on admin_audit (${theme}/${vp.name}): ${err.message}`);
            audEntry.loadError = err.message;
          }
          if (label === 'after') consoleReport.push(audEntry);
          await context.close();
        }
      }
    }

    if (label === 'after') {
      const reportPath = path.join(shotsRoot, 'console-report.json');
      fs.writeFileSync(reportPath, JSON.stringify(consoleReport, null, 2));
      console.log(`Saved console report to ${reportPath}`);
    }
    console.log(`Done. Captured ${capturedFiles.length} screenshots.`);
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
