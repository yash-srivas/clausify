const nodemailer = require('nodemailer');

function validAddress(address) {
  return typeof address === 'string' && address.length <= 254 &&
    /^[^\s<>,;@"\\]+@[^\s<>,;@"\\]+\.[^\s<>,;@"\\]+$/.test(address);
}

function externalAddress(address) {
  return validAddress(address) && !/\.(?:invalid|test|example|localhost)$/i.test(address) &&
    !/@example\.(?:com|net|org)$/i.test(address);
}

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function gmailSettings(env) {
  const user = env.SMTP_USER?.trim().toLowerCase();
  const password = env.SMTP_PASSWORD?.replace(/\s/g, '');
  const from = env.SMTP_FROM?.trim().toLowerCase() || user;
  if (!externalAddress(user) || !/@(?:gmail|googlemail)\.com$/.test(user) || !/^[a-z0-9]{16}$/i.test(password || '') ||
      from !== user || (env.SMTP_HOST && env.SMTP_HOST !== 'smtp.gmail.com') ||
      (env.SMTP_PORT && env.SMTP_PORT !== '587')) {
    throw failure('GMAIL_CONFIGURATION_INVALID');
  }
  return { host: 'smtp.gmail.com', port: 587, user, password, from };
}

function createRelay({ host, port, user, password, from }) {
  if (!host || !user || !password || !validAddress(from) || ![465, 587].includes(port)) throw failure('SMTP_CONFIGURATION_INVALID');
  const transport = nodemailer.createTransport({
    host, port, secure: port === 465, requireTLS: port === 587,
    tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
    auth: { user, pass: password }, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
    disableFileAccess: true, disableUrlAccess: true, logger: false, debug: false,
  });
  return {
    verify: () => transport.verify(),
    async send(to, subject, text, messageId) {
      if (!validAddress(to)) throw failure('RECIPIENT_INELIGIBLE');
      const result = await transport.sendMail({ from, to, subject, text, ...(messageId ? { messageId } : {}) });
      if (result.accepted?.length !== 1 || String(result.accepted[0]).toLowerCase() !== to.toLowerCase()) {
        throw failure('RELAY_ACCEPTANCE_UNCERTAIN');
      }
    },
  };
}

function deliveryFailure(error) {
  if (error?.code === 'RECIPIENT_INELIGIBLE') return 'RECIPIENT_INELIGIBLE';
  if (error?.code === 'EAUTH') return 'SMTP_AUTHENTICATION';
  if (error?.responseCode >= 500 && error.responseCode < 600) return 'SMTP_PERMANENT';
  if (error?.responseCode >= 400 && error.responseCode < 500) return 'SMTP_TRANSIENT';
  if (['EDNS', 'ECONNREFUSED', 'ETLS'].includes(error?.code) ||
      /^(CONN|EHLO|HELO|STARTTLS|AUTH\b.*|MAIL FROM|RCPT TO)$/.test(error?.command || '')) return 'SMTP_TRANSIENT';
  return 'SMTP_UNCERTAIN';
}

function safeDiagnostic(error) {
  if (['GMAIL_CONFIGURATION_INVALID', 'SMTP_CONFIGURATION_INVALID', 'RECIPIENT_INELIGIBLE'].includes(error?.code)) return error.code;
  return deliveryFailure(error);
}

module.exports = { validAddress, externalAddress, gmailSettings, createRelay, deliveryFailure, safeDiagnostic, failure };
