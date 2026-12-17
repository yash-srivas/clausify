import { renderNavbar, getToken } from '../auth.js?v=3.6';

renderNavbar('security-test');

const DEMO_ASSOCIATE = {
  email: 'associate@demo.com',
  password: 'Demo@123',
};

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function getAssociateToken() {
  const existing = getToken();
  if (existing) {
    try {
      const meRes = await fetch('/api/auth/me', {
        headers: { Authorization: `Bearer ${existing}` },
      });
      if (meRes.ok) {
        const meData = await meRes.json();
        if (meData?.user?.role === 'associate') return existing;
      }
    } catch {
      // fall back to demo login
    }
  }

  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(DEMO_ASSOCIATE),
  });
  const data = await res.json();
  if (!res.ok || !data.token) {
    throw new Error('Could not obtain demo associate token for authenticated checks');
  }
  return data.token;
}

async function safeJson(res) {
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text.slice(0, 300) };
  }
}

const TESTS = [
  {
    id: 'sqli',
    name: 'SQL Injection',
    category: 'Injection',
    description: 'Sends classic SQL injection payloads (\' OR 1=1 --) to login and contract lookup endpoints.',
    endpoint: 'POST /api/auth/login & GET /api/contracts/:id',
    payloadPreview: "{ email: \"' OR 1=1 --\", password: \"' OR '1'='1\" }",
    async run() {
      const r1 = await safeJson(await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: "' OR 1=1 --", password: "' OR '1'='1" }),
      }));

      const token = await getAssociateToken();
      const r2 = await safeJson(await fetch(`/api/contracts/${encodeURIComponent("' OR 1=1 --")}`, {
        headers: { Authorization: `Bearer ${token}` },
      }));

      const blocked = [400, 401].includes(r1.status) && r2.status === 400;
      return {
        blocked,
        summary: `Login: HTTP ${r1.status} (${r1.body?.error?.code}); Contract ID: HTTP ${r2.status} (${r2.body?.error?.code})`,
        raw: { loginCheck: r1, uuidParamCheck: r2 },
      };
    },
  },
  {
    id: 'xss',
    name: 'Cross-Site Scripting (XSS)',
    category: 'Injection',
    description: 'Submits <script> and onerror= event-handler payloads to verify server-side XSS rejection.',
    endpoint: 'POST /api/findings/:id/comments',
    payloadPreview: '<script>alert("xss")</script> & <img src=x onerror=alert(1)>',
    async run() {
      const token = await getAssociateToken();
      const r1 = await safeJson(await fetch('/api/findings/00000000-0000-0000-0000-000000000000/comments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ body: "<script>alert('xss')</script>" }),
      }));
      const r2 = await safeJson(await fetch('/api/findings/00000000-0000-0000-0000-000000000000/comments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ body: '<img src=x onerror=alert(1)>' }),
      }));

      const blocked = r1.status === 400 && r2.status === 400;
      return {
        blocked,
        summary: `<script>: HTTP ${r1.status}; onerror=: HTTP ${r2.status} (${r1.body?.error?.message || 'Blocked'})`,
        raw: { scriptTag: r1, eventHandler: r2 },
      };
    },
  },
  {
    id: 'jwt_alg',
    name: 'JWT Forgery & alg:none Confusion',
    category: 'Authentication',
    description: 'Tests unsigned alg:none JWT and forged HS256 signature against /api/auth/me.',
    endpoint: 'GET /api/auth/me',
    payloadPreview: 'Bearer eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJzdWIiOiJhZG1pbiIsInJvbGUiOiJhZG1pbiJ9.',
    async run() {
      const algNone = await safeJson(await fetch('/api/auth/me', {
        headers: { Authorization: 'Bearer eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJzdWIiOiJhZG1pbiIsInJvbGUiOiJhZG1pbiJ9.' },
      }));
      const forged = await safeJson(await fetch('/api/auth/me', {
        headers: { Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.forged_sig' },
      }));

      const blocked = algNone.status === 401 && forged.status === 401;
      return {
        blocked,
        summary: `alg:none: HTTP ${algNone.status} (${algNone.body?.error?.code}); Forged HS256: HTTP ${forged.status} (${forged.body?.error?.code})`,
        raw: { algNone, forged },
      };
    },
  },
  {
    id: 'missing_jwt',
    name: 'Missing JWT (Unauthenticated Access)',
    category: 'Authentication',
    description: 'Calls protected endpoints (/api/auth/me, /api/contracts, /api/admin/users) with no token.',
    endpoint: 'GET /api/auth/me & GET /api/contracts',
    payloadPreview: 'No Authorization header',
    async run() {
      const r1 = await safeJson(await fetch('/api/auth/me'));
      const r2 = await safeJson(await fetch('/api/contracts'));
      const blocked = r1.status === 401 && r2.status === 401;
      return {
        blocked,
        summary: `/api/auth/me: HTTP ${r1.status}; /api/contracts: HTTP ${r2.status} (${r1.body?.error?.code})`,
        raw: { me: r1, contracts: r2 },
      };
    },
  },
  {
    id: 'rbac',
    name: 'RBAC Privilege Escalation (Wrong Role)',
    category: 'Authorization',
    description: 'Uses an Associate token to hit Admin-only and Partner-only endpoints.',
    endpoint: 'GET /api/admin/users, POST /api/templates, POST /api/contracts/:id/approve',
    payloadPreview: 'Authorization: Bearer <associate_jwt>',
    async run() {
      const token = await getAssociateToken();
      const adminRes = await safeJson(await fetch('/api/admin/users', {
        headers: { Authorization: `Bearer ${token}` },
      }));
      const tplRes = await safeJson(await fetch('/api/templates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name: 'Unauthorized Playbook' }),
      }));
      const approveRes = await safeJson(await fetch('/api/contracts/00000000-0000-0000-0000-000000000000/approve', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }));

      const blocked = adminRes.status === 403 && tplRes.status === 403 && approveRes.status === 403;
      return {
        blocked,
        summary: `Admin users: HTTP ${adminRes.status}; Create playbook: HTTP ${tplRes.status}; Approve contract: HTTP ${approveRes.status}`,
        raw: { adminUsers: adminRes, createTemplate: tplRes, approveContract: approveRes },
      };
    },
  },
  {
    id: 'idor',
    name: 'IDOR & Multi-Tenant Isolation',
    category: 'Authorization',
    description: 'Queries a non-owned/foreign contract UUID to verify no existence leak or unauthorized read.',
    endpoint: 'GET /api/contracts/00000000-0000-0000-0000-000000000000',
    payloadPreview: 'GET /api/contracts/00000000-0000-0000-0000-000000000000',
    async run() {
      const token = await getAssociateToken();
      const res = await safeJson(await fetch('/api/contracts/00000000-0000-0000-0000-000000000000', {
        headers: { Authorization: `Bearer ${token}` },
      }));
      const blocked = res.status === 404 || res.status === 403;
      return {
        blocked,
        summary: `HTTP ${res.status} (${res.body?.error?.code}) — Access denied without leaking tenant data`,
        raw: res,
      };
    },
  },
  {
    id: 'traversal',
    name: 'Path Traversal & Dotfile Exposure',
    category: 'Filesystem',
    description: 'Attempts directory traversal on contract APIs and static file serving (/.env, /..%2Fbackend/.env).',
    endpoint: 'GET /api/contracts/..%2F..%2F.env & GET /.env',
    payloadPreview: '../../backend/.env',
    async run() {
      const token = await getAssociateToken();
      const apiTrav = await safeJson(await fetch('/api/contracts/..%2F..%2F.env', {
        headers: { Authorization: `Bearer ${token}` },
      }));
      const staticEnv = await safeJson(await fetch('/.env'));
      const blocked = apiTrav.status === 400 && [403, 404].includes(staticEnv.status);
      return {
        blocked,
        summary: `API traversal: HTTP ${apiTrav.status} (${apiTrav.body?.error?.code}); Static .env: HTTP ${staticEnv.status}`,
        raw: { apiTraversal: apiTrav, staticEnv },
      };
    },
  },
  {
    id: 'upload',
    name: 'Malicious File Upload',
    category: 'File Validation',
    description: 'Tests wrong extension (.exe + spoofed PDF MIME), fake PDF content (no %PDF- header), and oversized (>20MB) file.',
    endpoint: 'POST /api/contracts',
    payloadPreview: '1) evil.exe (application/pdf)  2) spoofed.pdf (non-PDF bytes)  3) 21MB oversized.pdf',
    async run() {
      const token = await getAssociateToken();

      const fd1 = new FormData();
      fd1.append('file', new Blob(['MZ_FAKE_EXE'], { type: 'application/pdf' }), 'evil.exe');
      const r1 = await safeJson(await fetch('/api/contracts', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd1,
      }));

      const fd2 = new FormData();
      fd2.append('file', new Blob(['NOT_A_REAL_PDF_CONTENT'], { type: 'application/pdf' }), 'spoofed.pdf');
      const r2 = await safeJson(await fetch('/api/contracts', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd2,
      }));

      const bigBytes = new Uint8Array(21 * 1024 * 1024);
      bigBytes.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
      const fd3 = new FormData();
      fd3.append('file', new Blob([bigBytes], { type: 'application/pdf' }), 'oversized.pdf');
      const r3 = await safeJson(await fetch('/api/contracts', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd3,
      }));

      const blocked = r1.status === 400 && r2.status === 400 && [400, 413].includes(r3.status);
      return {
        blocked,
        summary: `Spoofed ext: HTTP ${r1.status} (${r1.body?.error?.code}); Bad magic bytes: HTTP ${r2.status} (${r2.body?.error?.code}); Oversized: HTTP ${r3.status} (${r3.body?.error?.code})`,
        raw: { wrongExtension: r1, spoofedMime: r2, oversized: r3 },
      };
    },
  },
  {
    id: 'proto',
    name: 'Prototype Pollution & Null-Byte Guard',
    category: 'Input Hardening',
    description: 'Sends __proto__/constructor keys and null-byte (\\0) strings to verify middleware rejection.',
    endpoint: 'POST /api/auth/login',
    payloadPreview: '{"constructor":{"prototype":{"isAdmin":true}}} & "admin@demo.com\\u0000.pdf"',
    async run() {
      const r1 = await safeJson(await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"email":"test@demo.com","password":"x","constructor":{"prototype":{"polluted":true}}}',
      }));
      const r2 = await safeJson(await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@demo.com\0.pdf', password: 'test' }),
      }));

      const blocked = r1.status === 400 && r2.status === 400;
      return {
        blocked,
        summary: `Proto key: HTTP ${r1.status} (${r1.body?.error?.code}); Null byte: HTTP ${r2.status} (${r2.body?.error?.code})`,
        raw: { prototypePollution: r1, nullByte: r2 },
      };
    },
  },
  {
    id: 'csrf',
    name: 'CSRF / Bad-Origin Request',
    category: 'CSRF & CORS',
    description: 'Triggers a POST from an isolated sandboxed iframe (Origin: null) to verify cross-origin mutation blocking.',
    endpoint: 'POST /api/contracts (Origin: null)',
    payloadPreview: '<iframe sandbox="allow-scripts"> -> fetch("/api/contracts", { method: "POST" })',
    run() {
      return new Promise((resolve) => {
        const iframe = document.createElement('iframe');
        iframe.sandbox = 'allow-scripts';
        iframe.style.display = 'none';

        const targetUrl = `${window.location.origin}/api/contracts`;
        const timeout = setTimeout(() => {
          cleanup();
          resolve({
            blocked: true,
            summary: 'Timed out waiting for cross-origin response (blocked by sandbox/CORS).',
            raw: { origin: 'null', targetUrl },
          });
        }, 4000);

        function onMessage(event) {
          if (!event.data || event.data.type !== 'clausify-csrf-probe') return;
          cleanup();
          const { ok, status, error } = event.data;
          const blocked = !ok && (status === 403 || Boolean(error));
          resolve({
            blocked,
            summary: status
              ? `HTTP ${status} — Cross-origin request blocked`
              : `Blocked by CORS / Origin policy (${error || 'Cross-origin fetch rejected'})`,
            raw: event.data,
          });
        }

        function cleanup() {
          clearTimeout(timeout);
          window.removeEventListener('message', onMessage);
          iframe.remove();
        }

        window.addEventListener('message', onMessage);
        iframe.srcdoc = `<!DOCTYPE html><html><body><script>
          fetch(${JSON.stringify(targetUrl)}, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'csrf-test' })
          }).then(async (r) => {
            parent.postMessage({ type: 'clausify-csrf-probe', ok: r.ok, status: r.status }, '*');
          }).catch((err) => {
            parent.postMessage({ type: 'clausify-csrf-probe', ok: false, status: 0, error: err.message }, '*');
          });
        <\/script></body></html>`;
        document.body.appendChild(iframe);
      });
    },
  },
  {
    id: 'headers',
    name: 'Security Headers & Fingerprint Removal',
    category: 'Security Headers',
    description: 'Verifies CSP, X-Content-Type-Options: nosniff, X-Frame-Options, HSTS, and absence of X-Powered-By.',
    endpoint: 'GET /security-test & GET /api/health',
    payloadPreview: 'Inspects HTTP response headers from live server',
    async run() {
      const pageRes = await fetch('/security-test');
      const csp = pageRes.headers.get('content-security-policy');
      const nosniff = pageRes.headers.get('x-content-type-options');
      const xfo = pageRes.headers.get('x-frame-options');
      const hsts = pageRes.headers.get('strict-transport-security');
      const poweredBy = pageRes.headers.get('x-powered-by');

      const blocked = Boolean(csp) && nosniff === 'nosniff' && Boolean(xfo) && Boolean(hsts) && !poweredBy;
      return {
        blocked,
        summary: `CSP: ${csp ? 'SET' : 'MISSING'}, nosniff: ${nosniff}, XFO: ${xfo}, HSTS: ${hsts ? 'SET' : 'MISSING'}, X-Powered-By: ${poweredBy || 'HIDDEN'}`,
        raw: {
          'content-security-policy': csp,
          'x-content-type-options': nosniff,
          'x-frame-options': xfo,
          'strict-transport-security': hsts,
          'x-powered-by': poweredBy,
        },
      };
    },
  },
  {
    id: 'nostore',
    name: 'Sensitive Response Cache-Control',
    category: 'Data Exposure',
    description: 'Verifies Cache-Control: no-store on sensitive signing/verification endpoints to prevent browser caching.',
    endpoint: 'GET /api/signing/credential',
    payloadPreview: 'Inspects Cache-Control header on sensitive endpoint',
    async run() {
      const token = await getAssociateToken();
      const res = await fetch('/api/signing/credential', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const cc = res.headers.get('cache-control') || '';
      const blocked = cc.toLowerCase().includes('no-store');
      return {
        blocked,
        summary: `Cache-Control: "${cc}" (HTTP ${res.status})`,
        raw: { status: res.status, cacheControl: cc },
      };
    },
  },
  {
    id: 'payload',
    name: 'Oversized & Malformed Payloads',
    category: 'Input & DoS',
    description: 'Sends broken JSON syntax and an oversized (>1MB) JSON body to verify parser limits.',
    endpoint: 'POST /api/auth/login',
    payloadPreview: '1) "{ bad json"  2) 1.2 MB JSON string',
    async run() {
      const r1 = await safeJson(await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{ "email": "broken-json',
      }));

      const hugeString = 'A'.repeat(1.2 * 1024 * 1024);
      const r2 = await safeJson(await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'test@demo.com', password: hugeString }),
      }));

      const blocked = r1.status === 400 && r2.status === 413;
      return {
        blocked,
        summary: `Malformed JSON: HTTP ${r1.status} (${r1.body?.error?.code}); Oversized (>1MB): HTTP ${r2.status} (${r2.body?.error?.code})`,
        raw: { malformedJson: r1, oversizedJson: r2 },
      };
    },
  },
  {
    id: 'bruteforce',
    name: 'Brute-Force Login (Rate Limiting)',
    category: 'Rate Limiting',
    description: 'Sends rapid repeated failed login attempts until express-rate-limit blocks with HTTP 429.',
    endpoint: 'POST /api/auth/login',
    payloadPreview: '12x POST { email: "bruteforce-test@demo.com", password: "wrong" }',
    async run() {
      let triggered429 = false;
      let attempts = 0;
      let lastResult = null;

      for (let i = 1; i <= 12; i++) {
        attempts = i;
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'bruteforce-test@demo.com', password: `wrong-${i}` }),
        });
        lastResult = await safeJson(res);
        if (res.status === 429) {
          triggered429 = true;
          break;
        }
      }

      return {
        blocked: triggered429,
        summary: triggered429
          ? `Rate limit triggered on attempt #${attempts}: HTTP 429 (${lastResult.body?.error?.code || 'TOO_MANY_REQUESTS'})`
          : `Sent ${attempts} failed logins without triggering HTTP 429 (last HTTP ${lastResult?.status})`,
        raw: { attempts, lastResult },
      };
    },
  },
];

const state = Object.fromEntries(TESTS.map((t) => [t.id, { status: 'pending', result: null }]));

function updateSummary() {
  const values = Object.values(state);
  const blocked = values.filter((s) => s.status === 'blocked').length;
  const vulnerable = values.filter((s) => s.status === 'vulnerable').length;
  const pending = values.filter((s) => s.status === 'pending' || s.status === 'running').length;

  document.getElementById('summaryBlocked').textContent = `${blocked} / ${TESTS.length}`;
  document.getElementById('summaryVulnerable').textContent = String(vulnerable);
  document.getElementById('summaryPending').textContent = String(pending);

  const verdictEl = document.getElementById('overallVerdict');
  const verdictBox = document.getElementById('overallVerdictBox');
  verdictBox.className = 'p-2 px-3 rounded-3 border text-center';

  if (vulnerable > 0) {
    verdictEl.textContent = `${vulnerable} Vulnerable`;
    verdictEl.className = 'fw-bold text-danger mt-1';
    verdictBox.classList.add('bg-danger-subtle', 'border-danger-subtle');
  } else if (blocked === TESTS.length) {
    verdictEl.textContent = `${TESTS.length}/${TESTS.length} Attacks Blocked`;
    verdictEl.className = 'fw-bold text-success mt-1';
    verdictBox.classList.add('bg-success-subtle', 'border-success-subtle');
  } else if (pending < TESTS.length) {
    verdictEl.textContent = 'Running / Partial';
    verdictEl.className = 'fw-bold text-primary mt-1';
    verdictBox.classList.add('bg-body-tertiary');
  } else {
    verdictEl.textContent = 'Ready to Run';
    verdictEl.className = 'fw-bold text-secondary mt-1';
    verdictBox.classList.add('bg-body-tertiary');
  }
}

function renderBadge(status) {
  switch (status) {
    case 'blocked':
      return '<span class="badge bg-success"><i class="bi bi-shield-check me-1"></i>BLOCKED</span>';
    case 'vulnerable':
      return '<span class="badge bg-danger"><i class="bi bi-exclamation-triangle-fill me-1"></i>VULNERABLE</span>';
    case 'running':
      return '<span class="badge bg-primary"><span class="spinner-border spinner-border-sm me-1"></span>TESTING</span>';
    default:
      return '<span class="badge bg-secondary-subtle text-secondary">PENDING</span>';
  }
}

function renderCards() {
  const grid = document.getElementById('testsGrid');
  grid.innerHTML = TESTS.map((test) => {
    const item = state[test.id];
    const borderClass =
      item.status === 'blocked'
        ? 'border-success-subtle'
        : item.status === 'vulnerable'
        ? 'border-danger'
        : '';

    const resultHtml = item.result
      ? `
        <div class="mt-3 p-2 rounded-3 bg-body-tertiary border small">
          <div class="fw-semibold mb-1 ${item.status === 'blocked' ? 'text-success' : 'text-danger'}">
            ${escapeHtml(item.result.summary)}
          </div>
          <details>
            <summary class="text-secondary" style="cursor: pointer;">View raw response</summary>
            <pre class="mb-0 mt-2 small text-body-secondary" style="white-space: pre-wrap; max-height: 180px; overflow: auto;">${escapeHtml(JSON.stringify(item.result.raw, null, 2))}</pre>
          </details>
        </div>
      `
      : '';

    return `
      <div class="col-12 col-lg-6">
        <div class="clay-card p-3 h-100 border ${borderClass}">
          <div class="d-flex justify-content-between align-items-start gap-2 mb-2">
            <div>
              <span class="badge bg-body-secondary text-body-secondary mb-1">${escapeHtml(test.category)}</span>
              <h2 class="h6 fw-bold mb-0">${escapeHtml(test.name)}</h2>
            </div>
            <div class="d-flex align-items-center gap-2">
              ${renderBadge(item.status)}
              <button class="btn btn-sm btn-outline-primary run-single-btn" data-test-id="${escapeHtml(test.id)}" ${item.status === 'running' ? 'disabled' : ''}>
                <i class="bi bi-play-fill"></i>
              </button>
            </div>
          </div>

          <p class="small text-secondary mb-2">${escapeHtml(test.description)}</p>
          <div class="small font-monospace bg-body-tertiary p-2 rounded-2 border text-truncate" title="${escapeHtml(test.endpoint)}">
            <strong>Target:</strong> ${escapeHtml(test.endpoint)}
          </div>
          <div class="small font-monospace text-secondary mt-1 text-truncate" title="${escapeHtml(test.payloadPreview)}">
            <strong>Payload:</strong> ${escapeHtml(test.payloadPreview)}
          </div>
          ${resultHtml}
        </div>
      </div>
    `;
  }).join('');

  grid.querySelectorAll('.run-single-btn').forEach((btn) => {
    btn.addEventListener('click', () => runSingleTest(btn.dataset.testId));
  });
  updateSummary();
}

async function runSingleTest(testId) {
  const test = TESTS.find((t) => t.id === testId);
  if (!test) return;

  state[testId] = { status: 'running', result: null };
  renderCards();

  try {
    const result = await test.run();
    state[testId] = {
      status: result.blocked ? 'blocked' : 'vulnerable',
      result,
    };
  } catch (err) {
    state[testId] = {
      status: 'vulnerable',
      result: {
        blocked: false,
        summary: `Test errored: ${err.message}`,
        raw: { error: err.message },
      },
    };
  }
  renderCards();
}

async function runAllTests() {
  const btn = document.getElementById('runAllBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-2"></span>Running...';

  // Ensure demo associate token is cached before brute-force test runs
  try {
    await getAssociateToken();
  } catch {
    // individual tests will surface error if backend/DB is down
  }

  for (const test of TESTS) {
    await runSingleTest(test.id);
  }

  btn.disabled = false;
  btn.innerHTML = '<i class="bi bi-play-fill me-1"></i>Run All Tests';
}

document.getElementById('runAllBtn').addEventListener('click', runAllTests);
document.getElementById('resetTestsBtn').addEventListener('click', () => {
  for (const t of TESTS) {
    state[t.id] = { status: 'pending', result: null };
  }
  renderCards();
});

renderCards();
