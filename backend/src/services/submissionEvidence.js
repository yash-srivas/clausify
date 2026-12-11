const { workflowConflict } = require('./contractWorkflow');

async function freezeSubmission(client, contract, actorId, pendingRevision, pdfLength) {
  try {
    const { rows } = await client.query('SELECT * FROM public.freeze_contract_submission($1, $2, $3, $4, $5, $6)', [
      contract.id, actorId, contract.review_revision, pendingRevision, contract.file_hash.toLowerCase(), pdfLength,
    ]);
    return rows[0];
  } catch (err) {
    if (err.code === 'P1D02') throw workflowConflict('SUBMISSION_SNAPSHOT_INVALID', 'The submission inputs could not be verified');
    throw err;
  }
}

async function readPendingSubmission(client, contract, actorId) {
  try {
    const { rows } = await client.query('SELECT * FROM public.read_pending_submission($1, $2, $3)', [
      contract.id, actorId, contract.review_revision,
    ]);
    return rows[0];
  } catch (err) {
    if (err.code === 'P1D02') throw workflowConflict('SUBMISSION_SNAPSHOT_INVALID', 'The pending submission evidence failed verification');
    throw err;
  }
}

module.exports = { freezeSubmission, readPendingSubmission };
