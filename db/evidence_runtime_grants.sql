-- Run as the database owner after 002. The role must already be provisioned separately.
GRANT CONNECT ON DATABASE :"db_name" TO :"runtime_role";
GRANT USAGE ON SCHEMA public TO :"runtime_role";
GRANT SELECT ON public.organizations, public.users, public.templates, public.template_clauses,
    public.template_versions, public.contracts, public.contract_chunks, public.findings, public.comments,
    public.approvals, public.audit_logs, public.api_usage, public.analysis_cache TO :"runtime_role";
GRANT INSERT ON public.users, public.templates, public.template_clauses, public.template_versions,
    public.contracts, public.contract_chunks, public.findings, public.comments, public.approvals,
    public.audit_logs, public.api_usage, public.analysis_cache TO :"runtime_role";
GRANT UPDATE ON public.users, public.templates, public.template_clauses, public.findings TO :"runtime_role";
GRANT UPDATE (status, failure_reason, overall_risk_score, updated_at, analyzed_at, template_id,
    page_count, review_revision, analysis_ingested_fingerprint) ON public.contracts TO :"runtime_role";
GRANT DELETE ON public.contract_chunks, public.findings TO :"runtime_role";
GRANT USAGE ON SEQUENCE public.audit_logs_id_seq TO :"runtime_role";

REVOKE ALL ON public.evidence_events, public.evidence_snapshots, public.checkpoint_outbox FROM :"runtime_role";
GRANT EXECUTE ON FUNCTION public.record_contract_evidence(uuid, text, uuid, text, uuid, bigint, bigint, jsonb, jsonb)
    TO :"runtime_role";
