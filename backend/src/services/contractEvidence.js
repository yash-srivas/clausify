const { createHash } = require('node:crypto');

function evidenceTextDigest(value) {
  return value == null ? null : createHash('sha256').update(value, 'utf8').digest('hex');
}

function appendContractEvidence(client, { contractId, action, actor, before, after, affected = {}, changes = {} }) {
  return client.query(
    'SELECT public.record_contract_evidence($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb)',
    [contractId, action, actor.id, actor.role, actor.organization_id, before, after,
      JSON.stringify(affected), JSON.stringify(changes)]
  );
}

module.exports = { appendContractEvidence, evidenceTextDigest };
