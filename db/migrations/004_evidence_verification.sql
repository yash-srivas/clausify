-- Authorized evidence read. The contract lock gives a consistent snapshot of the workflow and chain.
CREATE OR REPLACE FUNCTION public.read_submission_evidence(p_contract_id uuid, p_snapshot_id uuid, p_actor_id uuid)
RETURNS TABLE(snapshot_bytes bytea, snapshot_sha256 text, draft_revision text, pending_revision text,
              events jsonb, decision jsonb, acknowledged_sequence text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
DECLARE c public.contracts; s public.evidence_snapshots;
        event_count bigint; event_bytes bigint; max_event integer; note_bytes integer;
BEGIN
    c := public.lock_submission_contract(p_contract_id, p_actor_id);
    SELECT * INTO s FROM public.evidence_snapshots es WHERE es.id = p_snapshot_id AND es.contract_id = c.id;
    IF s.id IS NOT NULL AND s.organization_id IS DISTINCT FROM c.organization_id THEN
        RAISE EXCEPTION 'Evidence scope mismatch' USING ERRCODE = 'P1D02';
    END IF;
    SELECT count(*), coalesce(sum(octet_length(e.canonical_bytes)), 0), coalesce(max(octet_length(e.canonical_bytes)), 0)
        INTO event_count, event_bytes, max_event FROM (
            SELECT e.canonical_bytes FROM public.evidence_events e WHERE e.contract_id = c.id ORDER BY e.sequence LIMIT 8193
        ) e;
    SELECT coalesce(max(octet_length(a.note)), 0) INTO note_bytes FROM public.approvals a
        WHERE a.contract_id = c.id AND a.evidence_snapshot_id = s.id;
    IF event_count > 8192 OR max_event > 262144 OR octet_length(s.canonical_bytes) > 4194304
       OR event_bytes + coalesce(octet_length(s.canonical_bytes), 0) + note_bytes > 8388608 THEN
        RAISE EXCEPTION 'Evidence exceeds the verification budget' USING ERRCODE = 'P1D04';
    END IF;
    IF s.id IS NULL THEN
        IF EXISTS (SELECT 1 FROM public.evidence_events e WHERE e.contract_id = c.id AND e.action = 'review_submitted'
                   AND convert_from(e.canonical_bytes,'UTF8')::jsonb #>> '{affected,snapshot_id}' = p_snapshot_id::text) THEN
            RAISE EXCEPTION 'Referenced submission snapshot is missing' USING ERRCODE = 'P1D02';
        END IF;
        RETURN;
    END IF;
    RETURN QUERY SELECT s.canonical_bytes, encode(s.snapshot_hash,'hex'), s.draft_revision::text, s.pending_review_revision::text,
        coalesce((SELECT jsonb_agg(jsonb_build_object('sequence',e.sequence::text,'hash',encode(e.event_hash,'hex'),
            'previous_hash',encode(e.previous_hash,'hex'),'organization_id',e.organization_id,'action',e.action,
            'revision_before',e.revision_before::text,'revision_after',e.revision_after::text,
            'bytes',encode(e.canonical_bytes,'base64')) ORDER BY e.sequence)
          FROM public.evidence_events e WHERE e.contract_id = c.id), '[]'::jsonb),
        (SELECT jsonb_build_object('id',a.id,'contract_id',a.contract_id,'snapshot_id',a.evidence_snapshot_id,
            'decided_by',a.decided_by,'decision',a.decision,'note',a.note)
          FROM public.approvals a WHERE a.contract_id = c.id AND a.evidence_snapshot_id = s.id),
        (SELECT coalesce(max(q.event_sequence), 0)::text FROM public.checkpoint_outbox q
          WHERE q.contract_id = c.id AND q.delivered_at IS NOT NULL);
END;
$function$;

REVOKE ALL ON FUNCTION public.read_submission_evidence(uuid, uuid, uuid) FROM PUBLIC;
