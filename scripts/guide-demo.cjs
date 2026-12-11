const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { randomBytes, randomUUID, generateKeyPairSync } = require('node:crypto');
const assert = require('node:assert/strict');
const { demoMailConfig } = require('./guide-demo-mail-config.cjs');

const root = path.resolve(__dirname, '..');
const backend = path.join(root, 'backend');
const fromBackend = createRequire(path.join(backend, 'package.json'));
const directory = path.join(root, '.clausify-guide-demo');
const host = '127.0.0.1';
const ports = { web: 3100, mail: 3101, ai: 8100, db: 55435 };
const name = 'clausify_guide_demo';
const scope = 'clausify.guide-demo';
const site = `http://${host}:${ports.web}`;
const inbox = `http://${host}:${ports.mail}`;
const uploads = path.join(directory, 'uploads');
const sampleDirectory = path.join(directory, 'samples');
const stateFile = path.join(directory, 'demo.json');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const secret = () => randomBytes(24).toString('base64url');
const sqlString = value => "'" + String(value).replaceAll("'", "''") + "'";
const app = file => require(path.join(backend, 'src', file));

function localEnvironment(values) {
  const inherited = ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ComSpec'];
  return { ...Object.fromEntries(inherited.filter(key => process.env[key]).map(key => [key, process.env[key]])), ...values };
}

function docker(args, { input, environment } = {}) {
  const result = spawnSync('docker', args, { input, env: environment, encoding: 'utf8', windowsHide: true, timeout: 90000 });
  if (result.status !== 0) throw new Error(`Docker ${args[0]} failed`);
  return result.stdout.trim();
}

async function until(probe, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { const value = await probe(); if (value) return value; } catch {}
    await pause(250);
  }
  throw new Error(`${label} did not become ready`);
}

function listen(server, port) {
  return new Promise((resolve, reject) => server.once('error', reject).listen(port, host, resolve));
}

async function checkPort(port) {
  const probe = http.createServer();
  await listen(probe, port);
  await new Promise(resolve => probe.close(resolve));
}

const safeHtml = value => String(value).replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[ch]);

async function runApi() {
  fromBackend('dotenv').config = () => ({ parsed: {} });
  const mail = app('services/reviewMail');
  const { createRelay, failure, safeDiagnostic } = app('services/smtpRelay');
  const config = demoMailConfig(process.env);
  const { pool } = app('config/db');
  const { rows: [identity] } = await pool.query('SELECT current_user AS role,current_database() AS db');
  const expectedRole = process.env.DEMO_RUNTIME_ROLE || 'clausify_runtime';
  assert.match(expectedRole, /^(clausify_runtime|clausify_demo_runtime_[a-f0-9]{12})$/);
  assert.deepEqual(identity, { role: expectedRole, db: name });
  const messages = [];
  function capture(to, subject, text, extra = {}) {
    if (typeof to !== 'string' || !to.endsWith('@clausify.demo.invalid')) throw new Error('Demo mail accepts only synthetic recipients');
    messages.unshift({ to, subject, text, ...extra });
    if (messages.length > 100) messages.pop();
  }
  let send;
  if (config.mode === 'smtp') {
    const { rows: accounts } = await pool.query(`SELECT lower(u.email) AS email,u.role FROM public.users u
      JOIN public.organizations o ON o.id=u.organization_id
      WHERE o.slug='clausify-guide-demo' AND lower(u.email)=ANY($1::text[]) AND u.is_active`, [config.recipients]);
    if (!accounts.some(row => row.email === config.qa.associate && row.role === 'associate') ||
        !accounts.some(row => row.email === config.qa.partner && row.role === 'partner')) throw failure('SMTP_QA_ACCOUNTS_REQUIRED');
    const relay = createRelay(config.smtp);
    try { if (!await relay.verify()) throw failure('RELAY_ACCEPTANCE_UNCERTAIN'); }
    catch (error) { throw failure(safeDiagnostic(error)); }
    send = (to, subject, text, messageId) => {
      if (!config.recipients.includes(to.toLowerCase())) throw failure('RECIPIENT_INELIGIBLE');
      return relay.send(to, subject, text, messageId);
    };
    const otpSender = mail.createOtpSender(send);
    mail.sendOtp = (email, otp, purpose) => {
      if (email.toLowerCase() !== config.qa.associate) throw failure('RECIPIENT_INELIGIBLE');
      return otpSender(email, otp, purpose);
    };
  } else {
    send = (to, subject, text, _messageId, extra) => capture(to, subject, text, extra);
    mail.sendOtp = mail.createOtpSender(send);
  }

  const mailbox = http.createServer((req, res) => {
    const url = new URL(req.url, inbox);
    const recipient = url.searchParams.get('to');
    const visible = messages.filter(message => !recipient || message.to === recipient);
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    if (url.pathname === '/messages') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(visible));
      return;
    }
    if (url.pathname !== '/') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" });
    res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Clausify demo inbox</title><style>
      body{font:16px system-ui;background:#f3f7fa;color:#172c40;max-width:820px;margin:3rem auto;padding:0 1.2rem}
      nav,article{background:white;border:1px solid #d6e1eb;border-radius:12px;padding:1rem 1.25rem;margin:.8rem 0}
      a{color:#155288} code{font-size:1.4rem;letter-spacing:.12em;color:#163a57} small{color:#526576}
      </style><h1>Clausify demo inbox</h1><p>Local test transport. No external email is sent.</p>
      <nav><a href="/">All messages</a> · <a href="/?to=associate@clausify.demo.invalid">Associate</a> ·
      <a href="/?to=partner@clausify.demo.invalid">Partner</a> · <a href="">Refresh</a></nav>
      ${visible.map(m => `<article><strong>${safeHtml(m.subject)}</strong><br><small>To ${safeHtml(m.to)}</small>
      ${m.otp ? `<p><code>${safeHtml(m.otp)}</code></p>` : ''}<p>${safeHtml(m.text)}</p></article>`).join('') || '<p>No messages in this inbox yet.</p>'}</html>`);
  });
  if (config.mode === 'mock') await listen(mailbox, ports.mail);
  await listen(http.createServer(app('app')), ports.web);
  console.log(config.mode === 'smtp' ? 'Guide demo email: Gmail SMTP (relay authentication verified)' : 'Guide demo email: local mock inbox');
  for (;;) {
    try {
      const outcome = await mail.publishNotice(send, { mode: config.mode, recipients: config.recipients });
      if (outcome && outcome !== 'SENT') console.error(`Demo review notification: ${outcome}`);
    }
    catch { console.error('Demo notification worker encountered a database error'); }
    await pause(350);
  }
}

async function makePdf(filename, subtitle) {
  const PDFDocument = fromBackend('pdfkit');
  const doc = new PDFDocument({ size: 'A4', margin: 54 });
  const chunks = [];
  const result = new Promise((resolve, reject) => {
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));
  });
  doc.fontSize(22).fillColor('#173957').text('Vendor services agreement');
  doc.moveDown().fontSize(11).fillColor('#203345').text(subtitle).moveDown();
  doc.fontSize(14).text('1. Liability').fontSize(11)
    .text('Vendor liability shall be unlimited. Vendor shall not be subject to any aggregate cap on damages whatsoever under this Agreement.');
  doc.moveDown().fontSize(14).text('2. Confidentiality').fontSize(11)
    .text('Both parties shall preserve confidential service records and deliver written notice within thirty days of a material incident.');
  doc.moveDown().fontSize(14).text('3. Term and renewal').fontSize(11)
    .text('This agreement automatically renews for successive annual periods unless either party gives written notice before the renewal date.');
  doc.moveDown().fontSize(9).text('Synthetic document for the Clausify college demonstration.');
  doc.end();
  const bytes = await result;
  if (filename) fs.writeFileSync(filename, bytes);
  return bytes;
}

function runningDemoId() {
  const [container] = JSON.parse(docker(['inspect', name]));
  if (container.Name !== `/${name}` || !container.State.Running || !Object.hasOwn(container.Config.Labels, scope) ||
      docker(['port', container.Id, '5432/tcp']) !== `${host}:${ports.db}`) {
    throw new Error('The isolated demo database did not pass identity checks');
  }
  return container.Id;
}

async function start(resume, freshLogins = false) {
  const mail = demoMailConfig(process.env);
  if (!resume && mail.mode !== 'mock') throw new Error('Start the isolated demo in mock mode before enabling SMTP');
  for (const port of [ports.web, ...(mail.mode === 'mock' ? [ports.mail] : []), ports.ai, ...(!resume ? [ports.db] : [])]) await checkPort(port);
  if (!resume && docker(['ps', '-a', '--filter', `name=^${name}$`, '--format', '{{.Names}}'])) throw new Error('A guide demo container already exists');
  if (fs.existsSync(directory) && (fs.lstatSync(directory).isSymbolicLink() || (!resume && fs.readdirSync(directory).length))) {
    throw new Error('The guide-demo directory already exists and is not empty');
  }
  if (resume) {
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(state.site, site);
    assert.equal(state.inbox, inbox);
  }
  for (const folder of ['', 'uploads', 'samples', 'witness', 'private', 'temp']) {
    fs.mkdirSync(path.join(directory, folder), { recursive: true, mode: 0o700 });
  }
  const owner = secret(), runtime = secret(), checkpoint = secret();
  const internalKey = secret(), jwtSecret = secret(), otpPepper = secret();
  const privateKey = path.join(directory, 'private', 'checkpoint.pem');
  const publicKey = path.join(directory, 'witness-public.pem');
  if (!resume) {
    const keys = generateKeyPairSync('ed25519');
    fs.writeFileSync(privateKey, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(publicKey, keys.publicKey.export({ type: 'spki', format: 'pem' }), { flag: 'wx' });
  }
  const storeDirectory = path.join(directory, 'witness');
  const witness = {
    CHECKPOINT_STORE_DIR: storeDirectory, CHECKPOINT_PUBLIC_KEY_FILE: publicKey,
    CHECKPOINT_STORE_ID: resume ? JSON.parse(fs.readFileSync(path.join(storeDirectory, 'store.json'), 'utf8')).payload.store_id : randomUUID(),
  };
  const uri = (role, password) => `postgresql://${role}:${password}@${host}:${ports.db}/${name}?sslmode=disable`;
  const runId = randomUUID().replaceAll('-', '').slice(0, 12);
  const runtimeRole = freshLogins ? `clausify_demo_runtime_${runId}` : 'clausify_runtime';
  const checkpointRole = freshLogins ? `clausify_demo_checkpoint_${runId}` : 'clausify_checkpoint';
  const runtimeUrl = uri(runtimeRole, runtime);
  const checkpointUrl = uri(checkpointRole, checkpoint);
  const id = resume ? runningDemoId() : docker(['run', '--detach', '--rm', '--pull=never', '--name', name, '--label', scope,
    '--tmpfs', '/var/lib/postgresql/data:rw,nosuid,size=512m', '-p', `${host}:${ports.db}:5432`,
    '-e', 'POSTGRES_PASSWORD', '-e', `POSTGRES_DB=${name}`, 'pgvector/pgvector:pg16'],
  { environment: { ...process.env, POSTGRES_PASSWORD: owner } });
  assert.match(id, /^[0-9a-f]{64}$/);
  const children = [];
  let stopping = false;
  let pool;
  function stop() {
    if (stopping) return;
    stopping = true;
    for (const child of children) child.kill();
    void pool?.end().catch(() => {});
    if (!resume) {
      try { docker(['stop', '-t', '8', id]); } catch {}
    }
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stop(); process.exit(0); });

  try {
    await until(() => docker(['exec', id, 'pg_isready', '-h', host, '-U', 'postgres', '-d', name]), 'Demo PostgreSQL', 60000);
    const read = file => fs.readFileSync(path.join(root, 'db', file), 'utf8');
    const role = (login, password) => `CREATE ROLE ${login} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD ${sqlString(password)};`;
    const mailMigration = read('migrations/010_review_mail_claims.sql');
    const runtimeGrants = ['evidence', 'submission', 'verification', 'signing', 'grounding', 'review_mail'].map(part => read(`${part}_runtime_grants.sql`));
    const logins = [role(runtimeRole, runtime), role(checkpointRole, checkpoint), ...runtimeGrants];
    const sql = [
      read('schema.sql'), read('migrations/001_review_integrity.sql'), read('migrations/002_evidence.sql'),
      read('migrations/003_frozen_submissions.sql'), read('migrations/004_evidence_verification.sql'),
      read('migrations/005_associate_signing.sql'), read('migrations/006_manual_clause_edits.sql'), read('migrations/007_source_grounded_analysis.sql'),
      read('migrations/008_clause_review_coverage.sql'),
      read('migrations/009_structured_playbooks.sql'),
      mailMigration,
      ...logins,
    ].join('\n');
    const provision = input => docker(['exec', '-i', id, 'psql', '-X', '-U', 'postgres', '-d', name, '-v', 'ON_ERROR_STOP=1', '-1',
      '-v', `db_name=${name}`, '-v', `runtime_role=${runtimeRole}`, '-v', `checkpoint_role=${checkpointRole}`, '-f', '-'], { input });
    if (resume) {
      provision(`DO $$BEGIN IF current_database() <> '${name}' OR to_regclass('public.review_mail_outbox') IS NULL THEN RAISE EXCEPTION 'wrong demo database'; END IF; END$$;\n${mailMigration}\n` +
        (freshLogins ? logins.join('\n') :
          `ALTER ROLE clausify_runtime PASSWORD ${sqlString(runtime)}; ALTER ROLE clausify_checkpoint PASSWORD ${sqlString(checkpoint)};\n` + read('review_mail_runtime_grants.sql')));
    } else {
      provision(sql);
      console.log('Demo database initialized with migrations 001–010');
    }

    const org = randomUUID(), template = randomUUID();
    const bcrypt = fromBackend('bcryptjs');
    const accounts = [
      ['associate', 'Demo Associate', 'Associate-Guide!27', 'associate'],
      ['partner', 'Demo Partner', 'Partner-Guide!48', 'partner'],
      ['qa-associate', 'Rehearsal Associate', secret(), 'associate'],
      ['qa-reject', 'Rehearsal Associate B', secret(), 'associate'],
    ].map(([prefix, label, password, roleName]) => ({
      id: randomUUID(), email: `${prefix}@clausify.demo.invalid`, label, password, role: roleName,
    }));
    const [associate, partner] = accounts;
    const seed = [
      `INSERT INTO organizations(id,name,slug) VALUES ('${org}', 'Clausify Guide Demo', 'clausify-guide-demo');`,
      ...accounts.map(user => `INSERT INTO users(id,organization_id,name,email,password_hash,role) VALUES ('${user.id}','${org}',${sqlString(user.label)},
        ${sqlString(user.email)},${sqlString(bcrypt.hashSync(user.password, 10))},${sqlString(user.role)});`),
      `INSERT INTO templates(id,organization_id,name,status) VALUES ('${template}','${org}','Demo Vendor Benchmark','active');`,
      `INSERT INTO template_clauses(template_id,clause_type,title,text) VALUES
        ('${template}','limitation_of_liability','Limitation of liability','Liability is capped at twelve months of fees.'),
        ('${template}','auto_renewal','Renewal','Renewal requires affirmative written consent.');`,
    ].join('\n');
    if (!resume) provision(seed + '\n' + require('./playbook-seed.cjs').playbookSeedSql());

    const shared = { DATABASE_URL: runtimeUrl, INTERNAL_API_KEY: internalKey, UPLOAD_DIR: uploads,
      TEMP: path.join(directory, 'temp'), TMP: path.join(directory, 'temp') };
    function child(label, program, args, options) {
      const processChild = spawn(program, args, { ...options, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] });
      children.push(processChild);
      processChild.on('error', () => { console.error(`Demo ${label} failed to launch`); stop(); process.exitCode = 1; });
      processChild.on('exit', code => {
        if (!stopping) { console.error(`Demo ${label} stopped (${code})`); stop(); process.exit(1); }
      });
    }
    const aiDir = path.join(root, 'ai-service');
    const aiSource = "import dotenv,uvicorn; dotenv.load_dotenv=lambda *a,**kw:False; uvicorn.run('app.main:app',host='127.0.0.1',port=8100,access_log=False)";
    child('AI', path.join(aiDir, '.venv', 'Scripts', 'python.exe'), ['-B', '-c', aiSource], {
      cwd: aiDir, env: localEnvironment({ ...shared, LLM_PROVIDER: 'mock', EMBEDDING_PROVIDER: 'mock', ANALYZE_BATCH_DELAY_MS: '0' }),
    });
    const fonts = { FINAL_REPORT_FONT_FILE: 'C:/Windows/Fonts/arial.ttf', FINAL_REPORT_BOLD_FONT_FILE: 'C:/Windows/Fonts/arialbd.ttf' };
    const apiReaders = [__filename, path.join(__dirname, 'guide-demo-mail-config.cjs'), path.join(backend, 'src'), path.join(backend, 'node_modules'), path.join(root, 'frontend'),
      ...Object.values(fonts),
      witness.CHECKPOINT_STORE_DIR, publicKey, uploads, shared.TEMP];
    const mailEnv = mail.mode === 'smtp' ? { CLAUSIFY_DEMO_MAIL_MODE: 'smtp', SMTP_USER: mail.smtp.user,
      SMTP_PASSWORD: mail.smtp.password, CLAUSIFY_QA_ASSOCIATE_EMAIL: mail.qa.associate, CLAUSIFY_QA_PARTNER_EMAIL: mail.qa.partner }
      : { CLAUSIFY_DEMO_MAIL_MODE: 'mock' };
    child('API', process.execPath, ['--permission', ...apiReaders.map(file => `--allow-fs-read=${file}`),
      `--allow-fs-write=${uploads}`, `--allow-fs-write=${shared.TEMP}`, __filename, 'api'], {
      cwd: backend, env: localEnvironment({ ...shared, ...witness, ...fonts, ...mailEnv, JWT_SECRET: jwtSecret, SIGNING_OTP_PEPPER: otpPepper,
        AI_SERVICE_URL: `http://${host}:${ports.ai}`, CORS_ORIGIN: site, NODE_ENV: 'production', DEMO_RUNTIME_ROLE: runtimeRole }),
    });
    await until(async () => {
      const data = await fetch(`http://${host}:${ports.ai}/health`).then(res => res.json());
      return data.status === 'healthy';
    }, 'Demo AI');
    await until(() => fetch(site + '/api/health').then(res => res.ok), 'Demo API');
    const store = await app('services/checkpointStore').loadCheckpointStore(
      { ...witness, CHECKPOINT_PRIVATE_KEY_FILE: privateKey }, { publisher: true, initialize: !resume });
    const pg = fromBackend('pg');
    pool = new pg.Pool({ connectionString: checkpointUrl, max: 1 });
    assert.equal((await pool.query('SELECT current_user AS role')).rows[0].role, checkpointRole);
    const { publishNext } = app('services/checkpointPublisher');
    async function checkpoints() {
      while (!stopping) {
        try { await publishNext(pool, store); }
        catch { if (!stopping) console.error('Demo checkpoint publisher encountered an error'); }
        await pause(220);
      }
    }
    void checkpoints();

    if (resume) {
      console.log('Guide demo resumed with its existing database, uploads and witness');
      return;
    }
    const sample = path.join(sampleDirectory, 'Vendor-Services-Review.pdf');
    await makePdf(sample, 'Guide walkthrough fixture');
    const run = require('./guide-demo-smoke.cjs');
    const result = await run({ site, inbox, accounts, template, makePdf, sampleDirectory, store, publicKey, witness });
    fs.writeFileSync(stateFile, JSON.stringify({ site, inbox, sample, credentials: [associate, partner].map(({ email, password }) =>
      ({ email, password })), ...result }, null, 2));
    console.log('Guide demo is ready');
  } catch (error) {
    stop();
    throw error;
  }
}

const resume = process.argv[2] === 'resume';
const launch = process.argv[2] === 'api' ? runApi() : start(resume, resume && process.argv.includes('--fresh-logins'));
launch.catch(error => { console.error(error.message); process.exit(1); });
