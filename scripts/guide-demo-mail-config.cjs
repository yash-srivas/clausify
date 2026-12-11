const { externalAddress, gmailSettings, failure } = require('../backend/src/services/smtpRelay');

function qaAddresses(env) {
  const associate = env.CLAUSIFY_QA_ASSOCIATE_EMAIL?.trim().toLowerCase();
  const partner = env.CLAUSIFY_QA_PARTNER_EMAIL?.trim().toLowerCase();
  if (!externalAddress(associate) || !externalAddress(partner) || associate === partner) {
    throw failure('QA_EMAIL_CONFIGURATION_INVALID');
  }
  return { associate, partner };
}

function demoMailConfig(env) {
  const mode = env.CLAUSIFY_DEMO_MAIL_MODE ?? 'mock';
  if (mode === 'mock') return { mode, recipients: [] };
  if (mode !== 'smtp') throw failure('DEMO_MAIL_MODE_INVALID');
  const qa = qaAddresses(env);
  const smtp = gmailSettings(env);
  return { mode, qa, recipients: [qa.associate, qa.partner], smtp };
}

module.exports = { demoMailConfig, qaAddresses };
