-- Uses an isolated database. The fixture includes 002 and 003 tests.
\ir 003_frozen_submissions.test.sql
ALTER TABLE public.approvals ADD COLUMN decided_by uuid, ADD COLUMN note text;
CREATE ROLE clausify_test_checkpoint NOLOGIN;
\set checkpoint_role clausify_test_checkpoint
\ir ../migrations/004_evidence_verification.sql
\ir ../migrations/004_evidence_verification.sql
\ir ../verification_runtime_grants.sql

SET ROLE clausify_test_runtime;
SELECT 1 / CASE WHEN EXISTS (SELECT 1
  FROM public.read_submission_evidence('00000000-0000-4000-8000-000000000023', :'frozen_snapshot_id',
                                      '00000000-0000-4000-8000-000000000003')
  WHERE convert_from(snapshot_bytes,'UTF8')::jsonb #>> '{contract,title}' = 'Original title'
                    AND snapshot_sha256 = :'frozen_snapshot_sha256' AND draft_revision = '9'
                    AND pending_revision = '10' AND jsonb_array_length(events) = 5
                    AND events->0->>'sequence' = '1' AND events->4->>'sequence' = '5'
                    AND decision->>'snapshot_id' = :'frozen_snapshot_id'
                    AND acknowledged_sequence = '0') THEN 1 ELSE 0 END AS frozen_evidence;
SELECT 1 / CASE WHEN NOT EXISTS (SELECT 1
  FROM public.read_submission_evidence('00000000-0000-4000-8000-000000000024', :'frozen_snapshot_id',
                                      '00000000-0000-4000-8000-000000000003')) THEN 1 ELSE 0 END AS wrong_contract;
SELECT set_config('test.frozen_snapshot', :'frozen_snapshot_id', false);
DO $$ BEGIN
    BEGIN
        PERFORM public.read_submission_evidence('00000000-0000-4000-8000-000000000023',
            current_setting('test.frozen_snapshot')::uuid,'00000000-0000-4000-8000-000000000002');
        RAISE EXCEPTION 'Cross-tenant evidence read succeeded';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    IF has_table_privilege(current_user, 'public.evidence_events', 'SELECT, UPDATE, DELETE')
       OR has_table_privilege(current_user, 'public.checkpoint_outbox', 'SELECT, UPDATE, DELETE') THEN
        RAISE EXCEPTION 'Application can access evidence tables directly';
    END IF;
END $$;
RESET ROLE;

BEGIN;
DELETE FROM public.evidence_snapshots WHERE id=:'newer_snapshot_id';
SELECT set_config('test.newer_snapshot', :'newer_snapshot_id', true);
SET LOCAL ROLE clausify_test_runtime;
DO $$ BEGIN
    BEGIN
        PERFORM public.read_submission_evidence('00000000-0000-4000-8000-000000000023',
            current_setting('test.newer_snapshot')::uuid,'00000000-0000-4000-8000-000000000003');
        RAISE EXCEPTION 'A submission whose snapshot disappeared was accepted';
    EXCEPTION WHEN SQLSTATE 'P1D02' THEN NULL;
    END;
END $$;
ROLLBACK;

BEGIN;
SET LOCAL ROLE clausify_test_checkpoint;
DO $$ BEGIN
    IF has_table_privilege(current_user,'public.evidence_events','INSERT, UPDATE, DELETE, TRUNCATE')
       OR has_table_privilege(current_user,'public.evidence_snapshots','SELECT')
       OR NOT has_column_privilege(current_user,'public.contracts','organization_id','SELECT')
       OR has_column_privilege(current_user,'public.contracts','file_path','SELECT')
       OR has_column_privilege(current_user,'public.checkpoint_outbox','contract_id','UPDATE')
       OR NOT has_column_privilege(current_user,'public.checkpoint_outbox','delivered_at','UPDATE')
       OR NOT has_column_privilege(current_user,'public.checkpoint_outbox','next_attempt_at','UPDATE')
       OR has_function_privilege(current_user,'public.read_submission_evidence(uuid,uuid,uuid)','EXECUTE') THEN
        RAISE EXCEPTION 'Checkpoint role is incorrectly scoped';
    END IF;
END $$;
-- Same table privileges as the publisher's SKIP LOCKED claim and ACK.
SELECT q.contract_id, q.event_sequence FROM public.checkpoint_outbox q
LEFT JOIN public.evidence_events e ON (e.contract_id,e.sequence)=(q.contract_id,q.event_sequence)
WHERE q.delivered_at IS NULL AND q.next_attempt_at <= clock_timestamp()
  AND NOT EXISTS (SELECT 1 FROM public.checkpoint_outbox earlier WHERE earlier.contract_id = q.contract_id
        AND earlier.event_sequence < q.event_sequence AND earlier.delivered_at IS NULL)
ORDER BY q.next_attempt_at, q.contract_id, q.event_sequence LIMIT 1 FOR UPDATE OF q SKIP LOCKED;
UPDATE public.checkpoint_outbox SET delivered_at=clock_timestamp()
    WHERE contract_id='00000000-0000-4000-8000-000000000023' AND event_sequence=1;
ROLLBACK;
