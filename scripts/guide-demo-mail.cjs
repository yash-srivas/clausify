const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const path = require('node:path');
const { createRelay, gmailSettings, failure, safeDiagnostic } = require('../backend/src/services/smtpRelay');
const { qaAddresses } = require('./guide-demo-mail-config.cjs');

const demo = 'clausify_guide_demo';
const sql = text => "'" + text.replaceAll("'", "''") + "'";
function docker(args, input) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(SMTP_|CLAUSIFY_QA_)/i.test(key)));
  const result = spawnSync('docker', args, { input, env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (result.status !== 0) throw failure('ISOLATED_DEMO_DATABASE_OPERATION_FAILED');
  return result.stdout.trim();
}

function demoSql(statement, readOnly = false) {
  const container = docker(['ps', '--no-trunc', '--filter', 'name=^' + demo + '$', '--filter', 'label=clausify.guide-demo', '--format', '{{.ID}}']);
  assert.match(container, /^[a-f0-9]{64}$/);
  assert.equal(docker(['port', container, '5432/tcp']), '127.0.0.1:55435');
  const guard = "DO $$ BEGIN IF current_database() <> 'clausify_guide_demo' OR NOT EXISTS " +
    "(SELECT 1 FROM public.organizations WHERE slug='clausify-guide-demo') THEN RAISE EXCEPTION 'wrong demo'; END IF; END $$;";
  return docker(['exec', '-i', container, 'psql', '-X', '-qAt', '-U', 'postgres', '-d', demo, '-v', 'ON_ERROR_STOP=1', '-f', '-'],
    (readOnly ? 'BEGIN READ ONLY;' : 'BEGIN;') + '\n' + guard + '\n' + statement + '\nCOMMIT;');
}

async function provision() {
  const addresses = qaAddresses(process.env);
  const passwords = [process.env.CLAUSIFY_QA_ASSOCIATE_PASSWORD, process.env.CLAUSIFY_QA_PARTNER_PASSWORD];
  const smtpPassword = process.env.SMTP_PASSWORD?.replace(/\s/g, '');
  if (passwords.some(value => !value || Buffer.byteLength(value) < 12 || Buffer.byteLength(value) > 72 ||
      value.includes('\0') || value.replace(/\s/g, '') === smtpPassword) || passwords[0] === passwords[1]) {
    throw failure('QA_PASSWORD_CONFIGURATION_INVALID');
  }
  const bcrypt = createRequire(path.resolve(__dirname, '../backend/package.json'))('bcryptjs');
  const rows = await Promise.all(Object.entries(addresses).map(async ([role, address], index) =>
    [role === 'associate' ? 'SMTP QA Associate' : 'SMTP QA Partner', address, await bcrypt.hash(passwords[index], 12), role]
      .map(sql).join(',')));
  // A conflict aborts both inserts. Existing identities remain untouched.
  demoSql("INSERT INTO public.users (organization_id,name,email,password_hash,role,is_active) " +
    "SELECT o.id, q.name,q.email,q.password_hash,q.role,true FROM public.organizations o CROSS JOIN (VALUES " +
    rows.map(row => '(' + row + ')').join(',') + ") q(name,email,password_hash,role) WHERE o.slug='clausify-guide-demo';");
  console.log('Created two new scoped QA accounts. Keep their credentials private.');
}

async function main() {
  const action = process.argv[2];
  if (process.argv.length !== 3) throw failure('USAGE_CHECK_TEST_EMAIL_PROVISION_STATUS');
  if (action === 'provision') return provision();
  if (action === 'status') {
    console.log(demoSql(
      "SELECT status, count(*) FROM (SELECT CASE " +
      "WHEN delivered_at IS NOT NULL THEN 'ACCEPTED_OR_CAPTURED' " +
      "WHEN relay_error IS NOT NULL THEN relay_error " +
      "WHEN relay_claimed_at < clock_timestamp()-interval '2 minutes' THEN 'UNCERTAIN_INTERRUPTED' " +
      "WHEN relay_claimed_at IS NOT NULL THEN 'IN_FLIGHT' " +
      "WHEN attempts >= 10 THEN 'RETRY_LIMIT' ELSE 'QUEUED' END AS status " +
      "FROM public.review_mail_outbox) x GROUP BY status ORDER BY status;", true) || 'No review notifications queued.');
    return;
  }
  if (!['check', 'test-email'].includes(action)) throw failure('USAGE_CHECK_TEST_EMAIL_PROVISION_STATUS');
  const config = gmailSettings(process.env);
  const relay = createRelay(config);
  if (!await relay.verify()) throw failure('RELAY_ACCEPTANCE_UNCERTAIN');
  console.log('Gmail relay authenticated over STARTTLS.');
  if (action === 'test-email') {
    await relay.send(config.user, 'Clausify SMTP test', 'This is a controlled Clausify test sent to the configured Gmail sender.');
    console.log('Gmail accepted the self-test. Confirm receipt in the inbox.');
  }
}

main().catch(error => {
  const safe = ['QA_EMAIL_CONFIGURATION_INVALID', 'QA_PASSWORD_CONFIGURATION_INVALID', 'ISOLATED_DEMO_DATABASE_OPERATION_FAILED',
    'USAGE_CHECK_TEST_EMAIL_PROVISION_STATUS'].includes(error.code) ? error.code : safeDiagnostic(error);
  console.error('Clausify demo email: ' + safe);
  process.exitCode = 1;
});
