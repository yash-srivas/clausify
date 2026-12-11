-- Apply after 003 to the dedicated Phase 1D.1 runtime role.
GRANT EXECUTE ON FUNCTION public.freeze_contract_submission(uuid, uuid, bigint, bigint, text, bigint),
    public.read_pending_submission(uuid, uuid, bigint) TO :"runtime_role";
