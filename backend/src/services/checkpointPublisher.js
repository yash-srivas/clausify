const { MAX_EVENTS, SHA, parseCanonical, requireEvidence, sha256 } = require('./evidenceFormat');

function checkEvent(row, sequence, previous) {
  const event = parseCanonical(row.canonical_bytes);
  requireEvidence(event?.format === 'clausify.evidence.event.v1' &&
    event.contract_id === row.contract_id && event.sequence === String(sequence) &&
    event.organization_id === row.organization_id && event.previous_hash === previous &&
    row.previous_hash === previous && SHA.test(row.event_hash) &&
    row.event_hash === sha256(row.canonical_bytes), 'Checkpoint event does not match its canonical digest or predecessor');
}

async function publishNext(pool, store) {
  const client = await pool.connect();
  let releaseError;
  try {
    await client.query('BEGIN');
    const { rows: [row] } = await client.query(`
      SELECT q.contract_id, q.event_sequence, e.organization_id,
             CASE WHEN octet_length(e.canonical_bytes) <= 262144 THEN e.canonical_bytes END AS canonical_bytes,
             encode(e.event_hash,'hex') AS event_hash, encode(e.previous_hash,'hex') AS previous_hash
      FROM public.checkpoint_outbox q
      LEFT JOIN public.evidence_events e ON (e.contract_id,e.sequence) = (q.contract_id,q.event_sequence)
      WHERE q.delivered_at IS NULL AND q.next_attempt_at <= clock_timestamp()
        AND NOT EXISTS (SELECT 1 FROM public.checkpoint_outbox earlier
          WHERE earlier.contract_id = q.contract_id AND earlier.event_sequence < q.event_sequence
            AND earlier.delivered_at IS NULL)
      ORDER BY q.next_attempt_at,q.contract_id,q.event_sequence LIMIT 1 FOR UPDATE OF q SKIP LOCKED`);
    if (row) {
      try {
        requireEvidence(row.canonical_bytes && Number(row.event_sequence) <= MAX_EVENTS, 'Missing or excessive checkpoint event');
        const sequence = Number(row.event_sequence);
        checkEvent(row, sequence, row.previous_hash);
        await store.publish(row.contract_id, sequence, row.event_hash, row.previous_hash);
      } catch (error) {
        await client.query(`UPDATE public.checkpoint_outbox SET next_attempt_at = clock_timestamp() + interval '30 seconds'
          WHERE contract_id = $1 AND event_sequence = $2`, [row.contract_id, row.event_sequence]);
        await client.query('COMMIT');
        return { state: 'RETRY', stream_id: row.contract_id, sequence: row.event_sequence, reason: error.state || 'UNAVAILABLE' };
      }
      await client.query(`UPDATE public.checkpoint_outbox SET delivered_at = clock_timestamp()
        WHERE contract_id = $1 AND event_sequence = $2`, [row.contract_id, row.event_sequence]);
    }
    await client.query('COMMIT');
    return row ? { state: 'PUBLISHED', stream_id: row.contract_id, sequence: row.event_sequence } : null;
  } catch (error) {
    await client.query('ROLLBACK').catch(rollbackError => { releaseError = rollbackError; });
    throw error;
  } finally {
    client.release(releaseError);
  }
}

async function auditInventory(pool, store, report) {
  let mismatches = 0;
  for await (const streamId of store.streams()) {
    const receipt = await store.readLatest(streamId);
    if (!receipt) continue;
    let previous = null;
    try {
      // Batched reads bound memory. Previously witnessed prefixes never change during ordinary writes.
      const count = Number(receipt.payload.sequence);
      for (let start = 1; start <= count; start += 32) {
        const end = Math.min(start + 31, count);
        const { rows } = await pool.query(`
          SELECT e.contract_id, e.sequence, e.organization_id,
                 CASE WHEN octet_length(e.canonical_bytes) <= 262144 THEN e.canonical_bytes END AS canonical_bytes,
                 encode(e.event_hash,'hex') AS event_hash, encode(e.previous_hash,'hex') AS previous_hash
          FROM public.evidence_events e JOIN public.contracts c ON c.id = e.contract_id
              AND c.organization_id IS NOT DISTINCT FROM e.organization_id
          WHERE e.contract_id = $1 AND e.sequence BETWEEN $2 AND $3 ORDER BY e.sequence`,
        [streamId, start, end]);
        requireEvidence(rows.length === end - start + 1, 'Witnessed stream is missing or truncated');
        for (const [offset, row] of rows.entries()) {
          requireEvidence(row.canonical_bytes && Number(row.sequence) === start + offset, 'Witnessed event is missing or invalid');
          checkEvent(row, start + offset, previous);
          previous = row.event_hash;
          const witness = await store.readAt(streamId, start + offset);
          requireEvidence(witness.payload.chain_head === previous, 'Witnessed event was rewritten');
        }
      }
      requireEvidence(previous === receipt.payload.chain_head, 'Witnessed stream was rewritten');
      report({ state: 'VERIFIED_THROUGH_CHECKPOINT', stream_id: streamId, sequence: receipt.payload.sequence });
    } catch (error) {
      if (error.state !== 'MISMATCH') throw error;
      mismatches += 1;
      report({ state: 'MISMATCH', stream_id: streamId, sequence: receipt.payload.sequence });
    }
  }
  return mismatches;
}

module.exports = { publishNext, auditInventory };
