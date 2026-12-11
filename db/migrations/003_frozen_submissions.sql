-- These functions reuse migration 002's canonical encoding and evidence tables.
CREATE OR REPLACE FUNCTION public.lock_submission_contract(p_contract_id uuid, p_actor_id uuid)
RETURNS public.contracts LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $function$
DECLARE c public.contracts;
BEGIN
    SELECT * INTO STRICT c FROM public.contracts WHERE id = p_contract_id FOR UPDATE;
    IF NOT EXISTS (
        SELECT 1 FROM public.users u WHERE u.id = p_actor_id AND u.is_active
          AND ((c.organization_id IS NULL AND u.id = c.uploaded_by)
               OR (c.organization_id = u.organization_id AND (u.role <> 'associate' OR u.id = c.uploaded_by)))
    ) THEN
        RAISE EXCEPTION 'Submission is outside the contract scope' USING ERRCODE = '42501';
    END IF;
    RETURN c;
END;
$function$;

CREATE OR REPLACE FUNCTION public.freeze_contract_submission(
    p_contract_id uuid, p_actor_id uuid, p_draft_revision bigint, p_pending_revision bigint,
    p_pdf_sha256 text, p_pdf_length bigint
) RETURNS TABLE(snapshot_id uuid, snapshot_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
DECLARE
    c public.contracts;
    artifact_name text;
    frozen bytea;
    provenance jsonb;
    provenance_row public.evidence_events;
BEGIN
    c := public.lock_submission_contract(p_contract_id, p_actor_id);
    IF c.status <> 'escalated' OR c.review_revision IS DISTINCT FROM p_pending_revision
       OR p_draft_revision IS NULL OR p_pending_revision <> p_draft_revision + 1
       OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_id AND u.role IN ('associate', 'partner')) THEN
        RAISE EXCEPTION 'Invalid submission state or revision' USING ERRCODE = 'P1D02';
    END IF;

    artifact_name := regexp_replace(replace(c.file_path, chr(92), '/'), '^.*/', '');
    IF artifact_name IS NULL OR artifact_name !~* '^[a-z0-9_-][a-z0-9_.-]*[.]pdf$'
       OR artifact_name ~* '^(con|prn|aux|nul|com[0-9]|lpt[0-9])[.]'
       OR p_pdf_sha256 IS NULL OR p_pdf_sha256 !~ '^[0-9a-f]{64}$'
       OR p_pdf_sha256 IS DISTINCT FROM lower(c.file_hash) OR p_pdf_length IS NULL OR p_pdf_length < 5 THEN
        RAISE EXCEPTION 'Invalid submission PDF metadata' USING ERRCODE = 'P1D02';
    END IF;

    SELECT * INTO provenance_row FROM public.evidence_events e
      WHERE e.contract_id = c.id AND e.organization_id IS NOT DISTINCT FROM c.organization_id
        AND e.action = 'analysis_published' AND e.revision_after <= p_draft_revision
      ORDER BY e.sequence DESC LIMIT 1;
    IF FOUND THEN
        IF public.digest(provenance_row.canonical_bytes, 'sha256') IS DISTINCT FROM provenance_row.event_hash THEN
            RAISE EXCEPTION 'Analysis evidence hash mismatch' USING ERRCODE = 'P1D02';
        END IF;
        provenance := convert_from(provenance_row.canonical_bytes, 'UTF8')::jsonb;
        IF lower(provenance #>> '{changes,pdf_sha256}') IS DISTINCT FROM p_pdf_sha256
           OR (provenance #>> '{affected,template_id}') IS DISTINCT FROM c.template_id::text THEN
            RAISE EXCEPTION 'The last analysis is bound to different contract inputs' USING ERRCODE = 'P1D02';
        END IF;
        provenance := jsonb_build_object('coverage', 'recorded', 'event_sequence', provenance_row.sequence::text,
            'event_sha256', encode(provenance_row.event_hash, 'hex'), 'publication', provenance->'changes');
    ELSE
        provenance := jsonb_build_object('coverage', 'not_recorded');
    END IF;

    -- A single statement freezes related display fields along with the protected review rows.
    SELECT convert_to(public.evidence_canonical_v1(jsonb_build_object(
      'format', 'clausify.submission.snapshot.v1',
      'draft_revision', p_draft_revision::text, 'pending_review_revision', p_pending_revision::text,
      'contract', jsonb_build_object('id', c.id, 'organization_id', c.organization_id, 'title', c.title,
          'original_filename', c.original_filename, 'page_count', c.page_count::text, 'overall_risk_score', c.overall_risk_score::text,
          'uploaded_by', c.uploaded_by, 'uploader_name', uploader.name,
          'analyzed_at', to_char(c.analyzed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),
      'submitted_by', jsonb_build_object('id', actor.id, 'name', actor.name, 'role', actor.role,
          'organization_id', actor.organization_id),
      'original_pdf', jsonb_build_object('sha256', p_pdf_sha256, 'byte_length', p_pdf_length::text,
          'artifact', jsonb_build_object('storage', 'clausify.upload_root.v1', 'filename', artifact_name)),
      'analysis', provenance,
      'benchmark', jsonb_build_object('id', c.template_id, 'name_at_submission', t.name,
          'version_at_submission', t.version::text),
      'findings', coalesce((SELECT jsonb_agg(jsonb_build_object(
          'id', f.id, 'contract_id', f.contract_id, 'clause_type', f.clause_type, 'risk_level', f.risk_level,
          'page', f.page::text, 'text_span', f.text_span, 'reason', f.reason, 'suggested_rewrite', f.suggested_rewrite,
          'template_clause_id', f.template_clause_id, 'template_clause_title', tc.title,
          'source', f.source, 'verified', f.verified, 'status', f.status,
          'created_at', to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'comments', coalesce((SELECT jsonb_agg(jsonb_build_object('id', cm.id, 'finding_id', cm.finding_id,
              'user_id', cm.user_id, 'user_name', commenter.name, 'user_role', commenter.role, 'body', cm.body,
              'created_at', to_char(cm.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
              ORDER BY cm.created_at, cm.id) FROM public.comments cm
              LEFT JOIN public.users commenter ON commenter.id = cm.user_id WHERE cm.finding_id = f.id), '[]'::jsonb)
          ) ORDER BY f.page, f.created_at, f.id)
          FROM public.findings f LEFT JOIN public.template_clauses tc ON tc.id = f.template_clause_id
            AND EXISTS (SELECT 1 FROM public.templates ft WHERE ft.id = tc.template_id
                        AND (ft.organization_id = c.organization_id OR ft.organization_id IS NULL))
          WHERE f.contract_id = c.id), '[]'::jsonb)
    )), 'UTF8') INTO frozen
    FROM public.users actor LEFT JOIN public.users uploader ON uploader.id = c.uploaded_by
    LEFT JOIN public.templates t ON t.id = c.template_id
        AND (t.organization_id = c.organization_id OR t.organization_id IS NULL)
    WHERE actor.id = p_actor_id;

    RETURN QUERY INSERT INTO public.evidence_snapshots AS s (contract_id, organization_id, draft_revision,
        pending_review_revision, canonical_bytes, snapshot_hash)
    VALUES (c.id, c.organization_id, p_draft_revision, p_pending_revision, frozen, public.digest(frozen, 'sha256'))
    RETURNING s.id, encode(s.snapshot_hash, 'hex');
END;
$function$;

CREATE OR REPLACE FUNCTION public.read_pending_submission(p_contract_id uuid, p_actor_id uuid, p_pending_revision bigint)
RETURNS TABLE(snapshot_id uuid, snapshot_sha256 text, payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
DECLARE
    c public.contracts;
    s public.evidence_snapshots;
    submission public.evidence_events;
    frozen jsonb;
    event_payload jsonb;
BEGIN
    c := public.lock_submission_contract(p_contract_id, p_actor_id);
    IF c.status <> 'escalated' OR c.review_revision IS DISTINCT FROM p_pending_revision THEN
        RAISE EXCEPTION 'Invalid pending submission revision' USING ERRCODE = 'P1D02';
    END IF;
    SELECT * INTO s FROM public.evidence_snapshots es WHERE es.contract_id = c.id
        AND es.pending_review_revision = p_pending_revision;
    SELECT * INTO submission FROM public.evidence_events e WHERE e.contract_id = c.id
        AND e.action = 'review_submitted' AND e.revision_after = p_pending_revision;
    IF s.id IS NULL THEN
        IF submission.sequence IS NOT NULL THEN
            IF public.digest(submission.canonical_bytes, 'sha256') IS DISTINCT FROM submission.event_hash
               OR (convert_from(submission.canonical_bytes, 'UTF8')::jsonb #>> '{affected,snapshot_id}') IS NOT NULL THEN
                RAISE EXCEPTION 'Pending submission snapshot is missing or its event is corrupt' USING ERRCODE = 'P1D02';
            END IF;
        END IF;
        RETURN;
    END IF;
    IF submission.sequence IS NULL OR s.organization_id IS DISTINCT FROM c.organization_id
       OR submission.organization_id IS DISTINCT FROM c.organization_id OR submission.revision_before IS DISTINCT FROM s.draft_revision
       OR public.digest(s.canonical_bytes, 'sha256') IS DISTINCT FROM s.snapshot_hash
       OR public.digest(submission.canonical_bytes, 'sha256') IS DISTINCT FROM submission.event_hash THEN
        RAISE EXCEPTION 'Pending submission evidence mismatch' USING ERRCODE = 'P1D02';
    END IF;
    frozen := convert_from(s.canonical_bytes, 'UTF8')::jsonb;
    event_payload := convert_from(submission.canonical_bytes, 'UTF8')::jsonb;
    IF (frozen->>'format') IS DISTINCT FROM 'clausify.submission.snapshot.v1'
       OR (frozen #>> '{contract,id}') IS DISTINCT FROM c.id::text
       OR (frozen #> '{contract,organization_id}') IS DISTINCT FROM coalesce(to_jsonb(c.organization_id), 'null'::jsonb)
       OR (frozen->>'draft_revision') IS DISTINCT FROM s.draft_revision::text
       OR (frozen->>'pending_review_revision') IS DISTINCT FROM p_pending_revision::text
       OR (event_payload #>> '{affected,snapshot_id}') IS DISTINCT FROM s.id::text
       OR (event_payload #>> '{changes,snapshot_sha256}') IS DISTINCT FROM encode(s.snapshot_hash, 'hex') THEN
        RAISE EXCEPTION 'Pending submission evidence binding mismatch' USING ERRCODE = 'P1D02';
    END IF;
    RETURN QUERY SELECT s.id, encode(s.snapshot_hash, 'hex'), frozen;
END;
$function$;

REVOKE ALL ON FUNCTION public.lock_submission_contract(uuid, uuid),
    public.freeze_contract_submission(uuid, uuid, bigint, bigint, text, bigint),
    public.read_pending_submission(uuid, uuid, bigint) FROM PUBLIC;
