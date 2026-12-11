-- Use only in a disposable database. Earlier fixtures verify the Phase 1D migrations.
\ir 004_evidence_verification.test.sql
\ir ../migrations/005_associate_signing.sql
\ir ../migrations/005_associate_signing.sql
\ir ../signing_runtime_grants.sql

BEGIN;
SET LOCAL ROLE clausify_test_runtime;
DO $tests$
BEGIN
    IF NOT has_table_privilege(current_user,'public.submission_signatures','INSERT')
       OR has_table_privilege(current_user,'public.submission_signatures','UPDATE, DELETE, TRUNCATE')
       OR has_table_privilege(current_user,'public.final_review_reports','UPDATE, DELETE, TRUNCATE')
       OR has_column_privilege(current_user,'public.signing_credentials','revoked_at','UPDATE')
       OR has_column_privilege(current_user,'public.signing_challenges','manifest','UPDATE')
       OR NOT has_column_privilege(current_user,'public.signing_challenges','consumed_at','UPDATE')
       OR NOT has_column_privilege(current_user,'public.signing_challenges','attempts','UPDATE') THEN
        RAISE EXCEPTION 'Signing ACL mismatch';
    END IF;
    BEGIN
        UPDATE public.contracts SET status='escalated', review_revision=6 WHERE id='00000000-0000-4000-8000-000000000021';
        SET CONSTRAINTS contract_requires_signature IMMEDIATE;
        RAISE EXCEPTION 'An unsigned update committed';
    EXCEPTION WHEN SQLSTATE 'P1E01' THEN NULL;
    END;
    BEGIN
        INSERT INTO public.contracts(id, organization_id, uploaded_by, status)
            VALUES ('11111111-1111-4111-8111-111111111999', '00000000-0000-4000-8000-000000000011',
                    '00000000-0000-4000-8000-000000000001', 'escalated');
        SET CONSTRAINTS new_contract_requires_signature IMMEDIATE;
        RAISE EXCEPTION 'An unsigned insert committed';
    EXCEPTION WHEN SQLSTATE 'P1E01' THEN NULL;
    END;
    BEGIN
        INSERT INTO public.approvals(contract_id,decided_by,decision)
            VALUES ('00000000-0000-4000-8000-000000000021','00000000-0000-4000-8000-000000000003','approved');
        SET CONSTRAINTS decision_requires_signature IMMEDIATE;
        RAISE EXCEPTION 'An unsigned approval committed';
    EXCEPTION WHEN SQLSTATE 'P1E01' THEN NULL;
    END;
END;
$tests$;
ROLLBACK;

SET ROLE clausify_test_checkpoint;
DO $tests$
BEGIN
    IF has_table_privilege(current_user,'public.signing_credentials','SELECT, INSERT, UPDATE, DELETE')
       OR has_table_privilege(current_user,'public.signing_challenges','SELECT, INSERT, UPDATE, DELETE')
       OR has_table_privilege(current_user,'public.submission_signatures','SELECT, INSERT, UPDATE, DELETE')
       OR has_table_privilege(current_user,'public.final_review_reports','SELECT, INSERT, UPDATE, DELETE')
       OR has_table_privilege(current_user,'public.review_mail_outbox','SELECT, INSERT, UPDATE, DELETE') THEN
        RAISE EXCEPTION 'Checkpoint received signing or mail privileges';
    END IF;
END;
$tests$;
RESET ROLE;
