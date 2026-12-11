-- Distinct, non-owner logins. Apply after 004.
GRANT EXECUTE ON FUNCTION public.read_submission_evidence(uuid, uuid, uuid) TO :"runtime_role";
GRANT CONNECT ON DATABASE :"db_name" TO :"checkpoint_role";
GRANT USAGE ON SCHEMA public TO :"checkpoint_role";
GRANT SELECT ON public.checkpoint_outbox, public.evidence_events TO :"checkpoint_role";
GRANT SELECT (id, organization_id) ON public.contracts TO :"checkpoint_role";
GRANT UPDATE (delivered_at, next_attempt_at) ON public.checkpoint_outbox TO :"checkpoint_role";
