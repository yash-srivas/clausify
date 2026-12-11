async function priorRequestChanges(client, contractId) {
  const { rows: [latest] } = await client.query(`
    SELECT id, decision, evidence_snapshot_id
    FROM public.approvals WHERE contract_id = $1
    ORDER BY decided_at DESC, id DESC LIMIT 1`, [contractId]);
  if (latest?.decision !== 'changes_requested' || !latest.evidence_snapshot_id) return null;
  return { approval_id: latest.id, snapshot_id: latest.evidence_snapshot_id };
}

module.exports = { priorRequestChanges };
