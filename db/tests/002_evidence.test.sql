-- Disposable PostgreSQL 16 fixture. Intentionally does not load schema.sql or seed data.
\set ON_ERROR_STOP on
CREATE EXTENSION pgcrypto;
CREATE ROLE clausify_test_runtime NOLOGIN;
CREATE TABLE public.users (id uuid PRIMARY KEY, role text, organization_id uuid, is_active boolean);
CREATE TABLE public.contracts (
    id uuid PRIMARY KEY, organization_id uuid, uploaded_by uuid, review_revision bigint DEFAULT 0,
    status text, failure_reason text, overall_risk_score integer, updated_at timestamptz, analyzed_at timestamptz,
    template_id uuid, page_count integer, analysis_ingested_fingerprint text
);
CREATE TABLE public.approvals (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), contract_id uuid, decision text);
CREATE TABLE public.audit_logs (id bigserial PRIMARY KEY);
DO $$
DECLARE table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['organizations','templates','template_clauses','template_versions',
        'contract_chunks','findings','comments','api_usage','analysis_cache'] LOOP
        EXECUTE format('CREATE TABLE public.%I (id uuid PRIMARY KEY)', table_name);
    END LOOP;
END $$;

\ir ../migrations/002_evidence.sql
\ir ../migrations/002_evidence.sql
\set runtime_role clausify_test_runtime
\set db_name postgres
\ir ../evidence_runtime_grants.sql

INSERT INTO public.users VALUES
 ('00000000-0000-4000-8000-000000000001','associate','00000000-0000-4000-8000-000000000011',true),
 ('00000000-0000-4000-8000-000000000002','partner','00000000-0000-4000-8000-000000000012',true);
INSERT INTO public.contracts (id, organization_id, uploaded_by, review_revision, status) VALUES
 ('00000000-0000-4000-8000-000000000021','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000001',4,'in_review'),
 ('00000000-0000-4000-8000-000000000022',NULL,'00000000-0000-4000-8000-000000000001',0,'uploaded');

SET ROLE clausify_test_runtime;
BEGIN;
UPDATE public.contracts SET review_revision=5 WHERE id='00000000-0000-4000-8000-000000000021';
SELECT public.record_contract_evidence('00000000-0000-4000-8000-000000000021','finding_status_changed',
   '00000000-0000-4000-8000-000000000001','associate','00000000-0000-4000-8000-000000000011',4,5,
   '{"finding_id":"fixture"}','{"before":"open","after":"accepted"}');
COMMIT;

SELECT public.record_contract_evidence('00000000-0000-4000-8000-000000000022','contract_uploaded',
   '00000000-0000-4000-8000-000000000001','associate','00000000-0000-4000-8000-000000000011',NULL,0,'{}','{}');

DO $$
BEGIN
    IF has_table_privilege(current_user, 'public.evidence_events', 'INSERT, UPDATE, DELETE, TRUNCATE')
       OR has_table_privilege(current_user, 'public.evidence_snapshots', 'INSERT, UPDATE, DELETE, TRUNCATE')
       OR has_table_privilege(current_user, 'public.checkpoint_outbox', 'INSERT, UPDATE, DELETE, TRUNCATE') THEN
        RAISE EXCEPTION 'Runtime received direct evidence write privileges';
    END IF;
    BEGIN
        UPDATE public.contracts SET status='escalated', review_revision=6 WHERE id='00000000-0000-4000-8000-000000000021';
        PERFORM public.record_contract_evidence('00000000-0000-4000-8000-000000000021','partner_decision',
           '00000000-0000-4000-8000-000000000002','partner','00000000-0000-4000-8000-000000000012',5,6,'{}','{}');
        RAISE EXCEPTION 'Foreign actor was allowed';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        UPDATE public.contracts SET status='failed' WHERE id='00000000-0000-4000-8000-000000000021';
        PERFORM public.record_contract_evidence('00000000-0000-4000-8000-000000000021','finding_status_changed',
           '00000000-0000-4000-8000-000000000001','associate','00000000-0000-4000-8000-000000000011',4,5,'{}','{}');
        RAISE EXCEPTION 'Duplicate revision/event was accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
END $$;
RESET ROLE;

DO $$
DECLARE first_event public.evidence_events;
        second_event public.evidence_events;
        upload_event public.evidence_events;
BEGIN
    SELECT * INTO STRICT first_event FROM public.evidence_events WHERE contract_id='00000000-0000-4000-8000-000000000021' AND sequence=1;
    SELECT * INTO STRICT second_event FROM public.evidence_events WHERE contract_id=first_event.contract_id AND sequence=2;
    SELECT * INTO STRICT upload_event FROM public.evidence_events WHERE contract_id='00000000-0000-4000-8000-000000000022';
    IF first_event.action <> 'evidence_baseline' OR first_event.revision_after <> 4 OR first_event.revision_before IS NOT NULL
       OR second_event.revision_before <> 4 OR second_event.revision_after <> 5
       OR second_event.previous_hash IS DISTINCT FROM first_event.event_hash
       OR upload_event.action <> 'contract_uploaded' OR upload_event.sequence <> 1 OR upload_event.organization_id IS NOT NULL
       OR convert_from(second_event.canonical_bytes, 'UTF8')::jsonb #>> '{actor,id}' <> '00000000-0000-4000-8000-000000000001'
       OR EXISTS (SELECT 1 FROM public.evidence_events WHERE public.digest(canonical_bytes,'sha256') <> event_hash)
       OR (SELECT count(*) FROM public.checkpoint_outbox) <> 3 THEN
        RAISE EXCEPTION 'Evidence chain or baseline mismatch';
    END IF;
    IF public.evidence_canonical_v1('{"z":["2",null,true],"a":"é"}') <> '{"a":"é","z":["2",null,true]}' THEN
        RAISE EXCEPTION 'Unexpected canonical bytes';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.contracts WHERE id=first_event.contract_id AND status='in_review' AND review_revision=5) THEN
        RAISE EXCEPTION 'Business write survived an evidence failure';
    END IF;
    BEGIN
        INSERT INTO public.evidence_snapshots (id,contract_id,organization_id,draft_revision,pending_review_revision,canonical_bytes,snapshot_hash)
        VALUES (gen_random_uuid(),first_event.contract_id,NULL,4,5,'fixture',public.digest('fixture','sha256'));
        RAISE EXCEPTION 'Wrong snapshot scope was accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
    INSERT INTO public.evidence_snapshots (id,contract_id,organization_id,draft_revision,pending_review_revision,canonical_bytes,snapshot_hash)
    VALUES ('00000000-0000-4000-8000-000000000031',first_event.contract_id,first_event.organization_id,4,5,'fixture',public.digest('fixture','sha256'));
    BEGIN
        INSERT INTO public.approvals (contract_id,decision,evidence_snapshot_id)
        VALUES (upload_event.contract_id,'approved','00000000-0000-4000-8000-000000000031');
        RAISE EXCEPTION 'An approval accepted another contract snapshot';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
END $$;
