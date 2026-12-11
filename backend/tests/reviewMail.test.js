jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
jest.mock('../src/services/contractWorkflow', () => ({ withTransaction: jest.fn() }));
const nodemailer = require('nodemailer');
const { gmailSettings, createRelay, deliveryFailure } = require('../src/services/smtpRelay');
const { withTransaction } = require('../src/services/contractWorkflow');
const { publishNotice, createOtpSender } = require('../src/services/reviewMail');
const { demoMailConfig } = require('../../scripts/guide-demo-mail-config.cjs');

const config = { CLAUSIFY_DEMO_MAIL_MODE: 'smtp', SMTP_USER: 'sender@gmail.com', SMTP_PASSWORD: 'abcd efgh ijkl mnop',
  CLAUSIFY_QA_ASSOCIATE_EMAIL: 'associate@clausify-qa.net', CLAUSIFY_QA_PARTNER_EMAIL: 'partner@clausify-qa.net' };

test('Gmail mode pins authenticated STARTTLS and rejects silent fallback', async () => {
  expect(demoMailConfig({ SMTP_PASSWORD: 'ignored' })).toEqual({ mode: 'mock', recipients: [] });
  const settings = demoMailConfig(config);
  expect(settings.smtp).toMatchObject({ host: 'smtp.gmail.com', port: 587, user: 'sender@gmail.com', password: 'abcdefghijklmnop' });
  expect(() => demoMailConfig({ ...config, SMTP_PASSWORD: '' })).toThrow('GMAIL_CONFIGURATION_INVALID');
  expect(() => gmailSettings({ ...config, SMTP_PORT: '465' })).toThrow('GMAIL_CONFIGURATION_INVALID');
  expect(() => gmailSettings({ ...config, SMTP_FROM: 'other@gmail.com' })).toThrow('GMAIL_CONFIGURATION_INVALID');
  expect(() => demoMailConfig({ ...config, CLAUSIFY_QA_PARTNER_EMAIL: 'partner@clausify.demo.invalid' })).toThrow('QA_EMAIL_CONFIGURATION_INVALID');
  const relay = { verify: jest.fn().mockResolvedValue(true),
    sendMail: jest.fn().mockResolvedValue({ accepted: [settings.qa.associate] }) };
  nodemailer.createTransport.mockReturnValue(relay);
  const client = createRelay(settings.smtp);
  await expect(client.verify()).resolves.toBe(true);
  const otp = createOtpSender(client.send);
  await otp(settings.qa.associate, '00220011', 'enroll');
  await otp(settings.qa.associate, '00220022', 'submit');
  expect(nodemailer.createTransport).toHaveBeenCalledWith(expect.objectContaining({
    requireTLS: true, secure: false, tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true }, debug: false,
  }));
  expect(relay.sendMail.mock.calls[0][0]).toMatchObject({ from: settings.smtp.user, to: settings.qa.associate, text: expect.stringContaining('register your browser signing key') });
  expect(relay.sendMail.mock.calls[1][0].text).toContain('sign this contract review');
});

test.each([
  ['submitted', 'waiting for your verification'], ['changes_requested', 'requested changes'],
  ['approved', 'approved'], ['rejected', 'rejected'],
])('queues a committed separate notification for %s', async (kind, wording) => {
  const candidate = { snapshot_id: 'snapshot', kind, attempts: 0, email: 'associate@clausify-qa.net' };
  const query = jest.fn().mockResolvedValueOnce({ rows: [candidate] })
    .mockResolvedValueOnce({ rows: [{ relay_claim: '2026-01-01 00:00:00.123456+00' }] }).mockResolvedValueOnce({ rowCount: 1 });
  let committed = false;
  withTransaction.mockReset().mockImplementation(async fn => {
    const result = await fn({ query });
    committed = true;
    return result;
  });
  const send = jest.fn(async () => expect(committed).toBe(true));
  expect(await publishNotice(send, { mode: 'smtp', recipients: [candidate.email] })).toBe('SENT');
  expect(query.mock.calls[0][0]).toContain('SKIP LOCKED');
  expect(query.mock.calls[0][1]).toEqual(['smtp', [candidate.email], 10]);
  expect(send).toHaveBeenCalledWith(candidate.email, 'Clausify review update', expect.stringContaining(wording),
    '<clausify.snapshot.' + kind + '@clausify.invalid>');
});

test.each([
  [{ code: 'ETIMEDOUT', command: 'DATA' }, 'UNCERTAIN', 'SMTP_UNCERTAIN'],
  [{ responseCode: 550, command: 'RCPT TO' }, 'FAILED', 'SMTP_PERMANENT'],
  [{ responseCode: 451 }, 'FAILED', 'RETRY_LIMIT'],
])('retains terminal claims with the safe outcome %j', async (problem, status, code) => {
  const query = jest.fn().mockResolvedValueOnce({ rows: [{ snapshot_id: 'snapshot', kind: 'approved', email: 'associate@clausify-qa.net',
    attempts: code === 'RETRY_LIMIT' ? 9 : 0 }] }).mockResolvedValueOnce({ rows: [{ relay_claim: 'claim' }] }).mockResolvedValueOnce({ rowCount: 1 });
  withTransaction.mockReset().mockImplementation(fn => fn({ query }));
  expect(await publishNotice(jest.fn().mockRejectedValue(problem))).toBe(status);
  expect(query.mock.calls[2][1]).toEqual(expect.arrayContaining([code, false]));
});

test('only an explicit temporary SMTP response or a pre-DATA failure can be retried', () => {
  expect(deliveryFailure({ code: 'ETIMEDOUT', command: 'CONN' })).toBe('SMTP_TRANSIENT');
  expect(deliveryFailure({ code: 'ETIMEDOUT', command: 'DATA' })).toBe('SMTP_UNCERTAIN');
  expect(deliveryFailure({ code: 'EAUTH', responseCode: 535 })).toBe('SMTP_AUTHENTICATION');
  expect(deliveryFailure({ responseCode: 451, command: 'DATA' })).toBe('SMTP_TRANSIENT');
});
