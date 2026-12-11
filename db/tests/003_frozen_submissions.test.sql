-- Run in the same disposable PostgreSQL fixture as 002. No base schema replay.
\ir 002_evidence.test.sql
ALTER TABLE public.contracts ADD COLUMN title text, ADD COLUMN original_filename text,
    ADD COLUMN file_path text, ADD COLUMN file_hash text;
ALTER TABLE public.users ADD COLUMN name text;
ALTER TABLE public.templates ADD COLUMN organization_id uuid, ADD COLUMN name text, ADD COLUMN version integer;
ALTER TABLE public.template_clauses ADD COLUMN template_id uuid, ADD COLUMN title text;
ALTER TABLE public.findings ADD COLUMN contract_id uuid, ADD COLUMN clause_type text, ADD COLUMN risk_level text,
    ADD COLUMN page integer, ADD COLUMN text_span text, ADD COLUMN reason text, ADD COLUMN suggested_rewrite text,
    ADD COLUMN template_clause_id uuid, ADD COLUMN source text, ADD COLUMN verified boolean,
    ADD COLUMN status text, ADD COLUMN created_at timestamptz;
ALTER TABLE public.comments ADD COLUMN finding_id uuid, ADD COLUMN user_id uuid, ADD COLUMN body text, ADD COLUMN created_at timestamptz;
\ir ../migrations/003_frozen_submissions.sql
\ir ../migrations/003_frozen_submissions.sql
\ir ../submission_runtime_grants.sql

UPDATE public.users SET name='Original Associate' WHERE id='00000000-0000-4000-8000-000000000001';
INSERT INTO public.users (id, role, organization_id, is_active, name)
VALUES ('00000000-0000-4000-8000-000000000003','partner','00000000-0000-4000-8000-000000000011',true,'Partner');
INSERT INTO public.templates VALUES ('00000000-0000-4000-8000-000000000041',NULL,'Benchmark',3);
INSERT INTO public.contracts (id, organization_id, uploaded_by, review_revision, status, title, original_filename,
    file_path, file_hash, overall_risk_score, template_id, page_count, analyzed_at) VALUES
 ('00000000-0000-4000-8000-000000000023','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000001',9,
  'in_review','Original title','Contract.pdf',E'uploads\\fixture.pdf',repeat('a',64),42,
  '00000000-0000-4000-8000-000000000041',2,'2026-01-02 03:04:05.123456+00'),
 ('00000000-0000-4000-8000-000000000024','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000001',10,
  'escalated','Legacy','Legacy.pdf','uploads/legacy.pdf',repeat('b',64),NULL,NULL,0,NULL);

SELECT public.record_contract_evidence('00000000-0000-4000-8000-000000000023','analysis_published',NULL,NULL,NULL,8,9,
   '{"template_id":"00000000-0000-4000-8000-000000000041"}',
   jsonb_build_object('pdf_sha256',repeat('a',64),'template_version','2','analysis_revision','1.234567'));
INSERT INTO public.findings (id, contract_id, clause_type, risk_level, page, text_span, reason, suggested_rewrite, source, verified, status, created_at)
VALUES ('00000000-0000-4000-8000-000000000051','00000000-0000-4000-8000-000000000023','liability','HIGH',1,
 'Original excerpt','Original rationale','Original rewrite','llm',true,'accepted','2026-01-02 03:04:05.987654+00');
INSERT INTO public.comments (id, finding_id, user_id, body, created_at)
VALUES ('00000000-0000-4000-8000-000000000061','00000000-0000-4000-8000-000000000051','00000000-0000-4000-8000-000000000001',
 'Original comment','2026-01-02 03:04:05.654321+00');

-- Repeating capture over the same source state yields the exact same digest.
BEGIN;
SET LOCAL ROLE clausify_test_runtime;
UPDATE public.contracts SET status='escalated', review_revision=10 WHERE id='00000000-0000-4000-8000-000000000023';
SELECT snapshot_sha256 FROM public.freeze_contract_submission('00000000-0000-4000-8000-000000000023',
    '00000000-0000-4000-8000-000000000001',9,10,repeat('a',64),42) \gset probe_
ROLLBACK;

BEGIN;
SET LOCAL ROLE clausify_test_runtime;
UPDATE public.contracts SET status='escalated', review_revision=10 WHERE id='00000000-0000-4000-8000-000000000023';
SELECT * FROM public.freeze_contract_submission('00000000-0000-4000-8000-000000000023',
    '00000000-0000-4000-8000-000000000001',9,10,repeat('a',64),42) \gset frozen_
SELECT 1 / CASE WHEN :'probe_snapshot_sha256' = :'frozen_snapshot_sha256' THEN 1 ELSE 0 END AS deterministic_digest;
SELECT public.record_contract_evidence('00000000-0000-4000-8000-000000000023','review_submitted',
   '00000000-0000-4000-8000-000000000001','associate','00000000-0000-4000-8000-000000000011',9,10,
   jsonb_build_object('snapshot_id', :'frozen_snapshot_id'), jsonb_build_object('snapshot_sha256', :'frozen_snapshot_sha256'));
COMMIT;

-- Drift in live rows cannot alter what the Partner sees or what the decision references.
UPDATE public.contracts SET title='Changed title' WHERE id='00000000-0000-4000-8000-000000000023';
UPDATE public.findings SET text_span='Different excerpt', status='dismissed' WHERE id='00000000-0000-4000-8000-000000000051';
UPDATE public.comments SET body='Different comment' WHERE id='00000000-0000-4000-8000-000000000061';
SET ROLE clausify_test_runtime;
DO $$
DECLARE pending record;
BEGIN
    SELECT * INTO STRICT pending FROM public.read_pending_submission('00000000-0000-4000-8000-000000000023',
        '00000000-0000-4000-8000-000000000003',10);
    IF pending.payload #>> '{contract,title}' <> 'Original title'
       OR pending.payload #>> '{original_pdf,artifact,filename}' <> 'fixture.pdf'
       OR pending.payload #>> '{original_pdf,byte_length}' <> '42'
       OR pending.payload #>> '{analysis,publication,template_version}' <> '2'
       OR pending.payload #>> '{benchmark,version_at_submission}' <> '3'
       OR pending.payload #>> '{findings,0,text_span}' <> 'Original excerpt'
       OR pending.payload #>> '{findings,0,status}' <> 'accepted'
       OR pending.payload #>> '{findings,0,comments,0,body}' <> 'Original comment'
       OR pending.payload #>> '{findings,0,comments,0,created_at}' <> '2026-01-02T03:04:05.654321Z' THEN
        RAISE EXCEPTION 'Frozen evidence changed with live rows';
    END IF;
    IF EXISTS (SELECT 1 FROM public.read_pending_submission('00000000-0000-4000-8000-000000000024',
        '00000000-0000-4000-8000-000000000003',10)) THEN
        RAISE EXCEPTION 'Legacy or wrong-contract review resolved another snapshot';
    END IF;
    BEGIN
        PERFORM public.read_pending_submission('00000000-0000-4000-8000-000000000023','00000000-0000-4000-8000-000000000002',10);
        RAISE EXCEPTION 'Cross-tenant snapshot read succeeded';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    IF has_table_privilege(current_user, 'public.evidence_snapshots', 'UPDATE, DELETE, INSERT') THEN
        RAISE EXCEPTION 'Runtime has direct snapshot write privileges';
    END IF;
END $$;
RESET ROLE;

-- Corruption fails closed even if an operator also replaces the snapshot's own digest.
BEGIN;
UPDATE public.evidence_snapshots SET canonical_bytes=convert_to(replace(convert_from(canonical_bytes,'UTF8'), 'Original title', 'Substitute title'),'UTF8'),
    snapshot_hash=public.digest(convert_to(replace(convert_from(canonical_bytes,'UTF8'), 'Original title', 'Substitute title'),'UTF8'),'sha256')
WHERE id=:'frozen_snapshot_id';
SET LOCAL ROLE clausify_test_runtime;
DO $$ BEGIN
    BEGIN
        PERFORM public.read_pending_submission('00000000-0000-4000-8000-000000000023','00000000-0000-4000-8000-000000000003',10);
        RAISE EXCEPTION 'Corrupt snapshot was accepted';
    EXCEPTION WHEN SQLSTATE 'P1D02' THEN NULL;
    END;
END $$;
ROLLBACK;

BEGIN;
SET LOCAL ROLE clausify_test_runtime;
SELECT snapshot_id FROM public.read_pending_submission('00000000-0000-4000-8000-000000000023',
    '00000000-0000-4000-8000-000000000003',10) \gset decision_
UPDATE public.contracts SET status='in_review', review_revision=11 WHERE id='00000000-0000-4000-8000-000000000023';
INSERT INTO public.approvals (contract_id, decision, evidence_snapshot_id)
VALUES ('00000000-0000-4000-8000-000000000023','changes_requested',:'decision_snapshot_id');
SELECT public.record_contract_evidence('00000000-0000-4000-8000-000000000023','partner_decision',
    '00000000-0000-4000-8000-000000000003','partner','00000000-0000-4000-8000-000000000011',10,11,
    jsonb_build_object('snapshot_id', :'decision_snapshot_id'),'{}');
COMMIT;

-- An evidence append failure must roll back a newly frozen submission with its state transition.
DO $$ BEGIN
    BEGIN
        UPDATE public.contracts SET status='escalated', review_revision=12 WHERE id='00000000-0000-4000-8000-000000000023';
        PERFORM public.freeze_contract_submission('00000000-0000-4000-8000-000000000023',
            '00000000-0000-4000-8000-000000000001',11,12,repeat('a',64),42);
        PERFORM public.record_contract_evidence('00000000-0000-4000-8000-000000000023','review_submitted',
            '00000000-0000-4000-8000-000000000001','associate','00000000-0000-4000-8000-000000000011',11,12,'{}','{"invalid_numeric_value":1}');
        RAISE EXCEPTION 'Invalid evidence was accepted';
    EXCEPTION WHEN invalid_parameter_value THEN NULL;
    END;
    IF EXISTS (SELECT 1 FROM public.evidence_snapshots WHERE contract_id='00000000-0000-4000-8000-000000000023' AND pending_review_revision=12)
       OR NOT EXISTS (SELECT 1 FROM public.contracts WHERE id='00000000-0000-4000-8000-000000000023' AND status='in_review' AND review_revision=11) THEN
        RAISE EXCEPTION 'Snapshot or status survived evidence failure';
    END IF;
END $$;

BEGIN;
SET LOCAL ROLE clausify_test_runtime;
UPDATE public.contracts SET status='escalated', review_revision=12 WHERE id='00000000-0000-4000-8000-000000000023';
SELECT * FROM public.freeze_contract_submission('00000000-0000-4000-8000-000000000023',
    '00000000-0000-4000-8000-000000000001',11,12,repeat('a',64),42) \gset newer_
SELECT public.record_contract_evidence('00000000-0000-4000-8000-000000000023','review_submitted',
   '00000000-0000-4000-8000-000000000001','associate','00000000-0000-4000-8000-000000000011',11,12,
   jsonb_build_object('snapshot_id', :'newer_snapshot_id'), jsonb_build_object('snapshot_sha256', :'newer_snapshot_sha256'));
COMMIT;

SELECT 1 / CASE WHEN :'frozen_snapshot_id' = :'decision_snapshot_id'
    AND :'frozen_snapshot_id' <> :'newer_snapshot_id'
    AND EXISTS (SELECT 1 FROM public.approvals WHERE evidence_snapshot_id = :'frozen_snapshot_id')
    AND EXISTS (SELECT 1 FROM public.evidence_snapshots WHERE id = :'frozen_snapshot_id'
                AND encode(snapshot_hash,'hex') = :'frozen_snapshot_sha256') THEN 1 ELSE 0 END AS history_retained;
