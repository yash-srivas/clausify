CREATE TABLE IF NOT EXISTS public.evidence_events (
    contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE RESTRICT,
    sequence bigint NOT NULL CHECK (sequence > 0),
    organization_id uuid,
    action text NOT NULL,
    revision_before bigint CHECK (revision_before >= 0),
    revision_after bigint NOT NULL CHECK (revision_after >= 0),
    recorded_at timestamptz NOT NULL,
    previous_hash bytea,
    event_hash bytea NOT NULL CHECK (octet_length(event_hash) = 32),
    canonical_bytes bytea NOT NULL,
    PRIMARY KEY (contract_id, sequence),
    UNIQUE (contract_id, revision_after),
    CHECK ((sequence = 1 AND previous_hash IS NULL) OR
           (sequence > 1 AND previous_hash IS NOT NULL AND octet_length(previous_hash) = 32))
);

CREATE INDEX IF NOT EXISTS idx_evidence_events_org_contract
    ON public.evidence_events (organization_id, contract_id, sequence);

-- Reserved for frozen submissions. Phase 1D.1 does not populate snapshots or dispatch checkpoints.
CREATE TABLE IF NOT EXISTS public.evidence_snapshots (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE RESTRICT,
    organization_id uuid,
    draft_revision bigint NOT NULL CHECK (draft_revision >= 0),
    pending_review_revision bigint NOT NULL CHECK (pending_review_revision > draft_revision),
    canonical_bytes bytea NOT NULL,
    snapshot_hash bytea NOT NULL CHECK (octet_length(snapshot_hash) = 32),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (contract_id, id),
    UNIQUE (contract_id, pending_review_revision)
);

CREATE TABLE IF NOT EXISTS public.checkpoint_outbox (
    contract_id uuid NOT NULL,
    event_sequence bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    delivered_at timestamptz,
    PRIMARY KEY (contract_id, event_sequence),
    FOREIGN KEY (contract_id, event_sequence) REFERENCES public.evidence_events(contract_id, sequence) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_checkpoint_outbox_pending ON public.checkpoint_outbox (next_attempt_at)
    WHERE delivered_at IS NULL;

ALTER TABLE public.approvals ADD COLUMN IF NOT EXISTS evidence_snapshot_id uuid;

DO $migration$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.approvals'::regclass
                   AND conname = 'approvals_evidence_snapshot_fk') THEN
        ALTER TABLE public.approvals ADD CONSTRAINT approvals_evidence_snapshot_fk
            FOREIGN KEY (contract_id, evidence_snapshot_id)
            REFERENCES public.evidence_snapshots(contract_id, id) ON DELETE RESTRICT;
    END IF;
END;
$migration$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_approvals_evidence_snapshot ON public.approvals (evidence_snapshot_id)
    WHERE evidence_snapshot_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.check_evidence_snapshot_scope() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
BEGIN
    PERFORM 1 FROM public.contracts c WHERE c.id = NEW.contract_id
        AND c.organization_id IS NOT DISTINCT FROM NEW.organization_id FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Evidence snapshot contract scope mismatch' USING ERRCODE = '23503';
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE TRIGGER evidence_snapshot_scope
    BEFORE INSERT OR UPDATE ON public.evidence_snapshots FOR EACH ROW
    EXECUTE FUNCTION public.check_evidence_snapshot_scope();

-- Canonical v1 uses UTF-8, C-sorted keys, preserved array order, and strings for numbers.
CREATE OR REPLACE FUNCTION public.evidence_canonical_v1(value jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog AS $function$
DECLARE result text;
BEGIN
    CASE jsonb_typeof(value)
    WHEN 'object' THEN
        SELECT '{' || coalesce(string_agg(to_jsonb(key)::text || ':' || public.evidence_canonical_v1(val),
               ',' ORDER BY key COLLATE "C"), '') || '}' INTO result FROM jsonb_each(value) AS entry(key, val);
    WHEN 'array' THEN
        SELECT '[' || coalesce(string_agg(public.evidence_canonical_v1(val), ',' ORDER BY position), '') || ']'
            INTO result FROM jsonb_array_elements(value) WITH ORDINALITY AS entry(val, position);
    WHEN 'number' THEN
        RAISE EXCEPTION 'Evidence canonical v1 requires numeric values to be encoded as strings' USING ERRCODE = '22023';
    ELSE
        result := value::text;
    END CASE;
    RETURN result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.record_contract_evidence(
    p_contract_id uuid, p_action text, p_actor_id uuid, p_actor_role text,
    p_actor_org uuid, p_revision_before bigint, p_revision_after bigint,
    p_affected jsonb, p_changes jsonb
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
DECLARE
    contract_row record;
    event_sequence bigint;
    previous_revision bigint;
    previous_digest bytea;
    digest_bytes bytea;
    event_bytes bytea;
    event_time timestamptz;
    action_name text;
    revision_start bigint;
    revision_end bigint;
    actor jsonb;
BEGIN
    SELECT organization_id, uploaded_by, review_revision INTO STRICT contract_row
        FROM public.contracts WHERE id = p_contract_id FOR UPDATE;

    IF p_action IS NULL OR p_action NOT IN ('contract_uploaded', 'analysis_published', 'finding_status_changed',
       'finding_rewrite_changed', 'finding_comment_added', 'review_submitted', 'partner_decision')
       OR jsonb_typeof(p_affected) IS DISTINCT FROM 'object' OR jsonb_typeof(p_changes) IS DISTINCT FROM 'object'
       OR p_revision_after IS DISTINCT FROM contract_row.review_revision
       OR (p_action = 'contract_uploaded' AND (p_revision_before IS NOT NULL OR p_revision_after <> 0))
       OR (p_action <> 'contract_uploaded' AND (p_revision_before IS NULL OR p_revision_before <> p_revision_after - 1)) THEN
        RAISE EXCEPTION 'Invalid contract evidence action or revision' USING ERRCODE = '22023';
    END IF;

    IF p_action = 'analysis_published' THEN
        IF p_actor_id IS NOT NULL OR p_actor_role IS NOT NULL OR p_actor_org IS NOT NULL THEN
            RAISE EXCEPTION 'Invalid AI evidence actor' USING ERRCODE = '22023';
        END IF;
    ELSIF p_actor_id IS NULL OR p_actor_role IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.users u WHERE u.id = p_actor_id AND u.is_active
          AND u.role = p_actor_role AND u.organization_id IS NOT DISTINCT FROM p_actor_org
          AND ((contract_row.organization_id IS NULL AND u.id = contract_row.uploaded_by)
               OR (contract_row.organization_id = u.organization_id AND (u.role <> 'associate' OR u.id = contract_row.uploaded_by)))
          AND (p_action NOT IN ('contract_uploaded', 'review_submitted', 'partner_decision')
               OR (p_action = 'contract_uploaded' AND u.id = contract_row.uploaded_by)
               OR (p_action = 'review_submitted' AND u.role IN ('associate', 'partner'))
               OR (p_action = 'partner_decision' AND u.role = 'partner'))
    ) THEN
        RAISE EXCEPTION 'Evidence actor is outside the contract scope' USING ERRCODE = '42501';
    END IF;

    SELECT sequence, event_hash, revision_after INTO event_sequence, previous_digest, previous_revision FROM public.evidence_events
        WHERE contract_id = p_contract_id ORDER BY sequence DESC LIMIT 1;
    IF p_revision_after <= previous_revision THEN
        RAISE EXCEPTION 'Evidence revision has already been reached' USING ERRCODE = '23505';
    END IF;

    FOREACH action_name IN ARRAY (CASE WHEN event_sequence IS NULL AND p_action <> 'contract_uploaded'
        THEN ARRAY['evidence_baseline', p_action] ELSE ARRAY[p_action] END) LOOP
        event_sequence := coalesce(event_sequence, 0) + 1;
        event_time := clock_timestamp();
        revision_start := p_revision_before;
        revision_end := p_revision_after;
        IF action_name = 'evidence_baseline' THEN
            revision_start := NULL;
            revision_end := p_revision_before;
            actor := jsonb_build_object('service', 'clausify.evidence');
        ELSIF p_action = 'analysis_published' THEN
            actor := jsonb_build_object('service', 'clausify.ai');
        ELSE
            actor := jsonb_build_object('id', p_actor_id, 'role', p_actor_role, 'organization_id', p_actor_org);
        END IF;

        event_bytes := convert_to(public.evidence_canonical_v1(jsonb_build_object(
            'format', 'clausify.evidence.event.v1', 'contract_id', p_contract_id,
            'organization_id', contract_row.organization_id, 'sequence', event_sequence::text,
            'previous_hash', encode(previous_digest, 'hex'), 'action', action_name, 'actor', actor,
            'recorded_at', to_char(event_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            'revision_before', revision_start::text, 'revision_after', revision_end::text,
            'affected', CASE WHEN action_name = 'evidence_baseline' THEN '{}'::jsonb ELSE p_affected END,
            'changes', CASE WHEN action_name = 'evidence_baseline'
                THEN '{"coverage":"begins_at_first_recorded_mutation","historical_events":"not_recorded"}'::jsonb
                ELSE p_changes END
        )), 'UTF8');
        digest_bytes := public.digest(event_bytes, 'sha256');
        INSERT INTO public.evidence_events (contract_id, sequence, organization_id, action, revision_before,
            revision_after, recorded_at, previous_hash, event_hash, canonical_bytes)
        VALUES (p_contract_id, event_sequence, contract_row.organization_id, action_name, revision_start,
                revision_end, event_time, previous_digest, digest_bytes, event_bytes);
        INSERT INTO public.checkpoint_outbox (contract_id, event_sequence) VALUES (p_contract_id, event_sequence);
        previous_digest := digest_bytes;
    END LOOP;
END;
$function$;

REVOKE ALL ON public.evidence_events, public.evidence_snapshots, public.checkpoint_outbox FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_contract_evidence(uuid, text, uuid, text, uuid, bigint, bigint, jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.evidence_canonical_v1(jsonb), public.check_evidence_snapshot_scope() FROM PUBLIC;
