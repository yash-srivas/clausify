CREATE TABLE IF NOT EXISTS public.signing_credentials (
    user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
    email text NOT NULL,
    public_key text NOT NULL UNIQUE,
    fingerprint text NOT NULL UNIQUE CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
    enrolled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    revoked_at timestamptz CHECK (revoked_at >= enrolled_at),
    PRIMARY KEY (user_id, organization_id, fingerprint)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_signing_credential ON public.signing_credentials(user_id, organization_id)
    WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS public.signing_challenges (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    email text NOT NULL,
    purpose text NOT NULL CHECK (purpose IN ('enroll', 'submit')),
    contract_id uuid REFERENCES public.contracts(id) ON DELETE CASCADE,
    manifest text NOT NULL CHECK (octet_length(manifest) <= 8192),
    public_key text NOT NULL,
    otp_digest bytea NOT NULL CHECK (octet_length(otp_digest) = 32),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '10 minutes'),
    consumed_at timestamptz,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
    CHECK ((purpose = 'enroll') = (contract_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_signing_challenges_user_time ON public.signing_challenges(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.submission_signatures (
    snapshot_id uuid PRIMARY KEY,
    contract_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    signer_id uuid NOT NULL,
    partner_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    credential_fingerprint text NOT NULL,
    challenge_id uuid NOT NULL UNIQUE,
    proof_bytes bytea NOT NULL CHECK (octet_length(proof_bytes) <= 16384),
    proof_sha256 text NOT NULL CHECK (proof_sha256 = encode(public.digest(proof_bytes, 'sha256'), 'hex')),
    FOREIGN KEY (contract_id, snapshot_id) REFERENCES public.evidence_snapshots(contract_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (signer_id, organization_id, credential_fingerprint)
        REFERENCES public.signing_credentials(user_id, organization_id, fingerprint) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.final_review_reports (
    snapshot_id uuid PRIMARY KEY REFERENCES public.submission_signatures(snapshot_id) ON DELETE RESTRICT,
    approval_id uuid NOT NULL UNIQUE REFERENCES public.approvals(id) ON DELETE RESTRICT,
    pdf_bytes bytea NOT NULL CHECK (octet_length(pdf_bytes) BETWEEN 5 AND 16777216),
    pdf_sha256 text NOT NULL CHECK (pdf_sha256 = encode(public.digest(pdf_bytes, 'sha256'), 'hex'))
);

CREATE TABLE IF NOT EXISTS public.review_mail_outbox (
    snapshot_id uuid NOT NULL REFERENCES public.submission_signatures(snapshot_id) ON DELETE RESTRICT,
    kind text NOT NULL CHECK (kind IN ('submitted', 'changes_requested', 'approved', 'rejected')),
    recipient_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    attempts integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    delivered_at timestamptz,
    PRIMARY KEY (snapshot_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_review_mail_pending ON public.review_mail_outbox(next_attempt_at) WHERE delivered_at IS NULL;

-- Prevent older writers from escalating or recording a new approval outside the signing workflow.
CREATE OR REPLACE FUNCTION public.require_signed_review_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.evidence_snapshots s JOIN public.submission_signatures p ON p.snapshot_id = s.id
        WHERE s.contract_id = NEW.id AND s.pending_review_revision = NEW.review_revision
            AND p.organization_id = NEW.organization_id AND p.signer_id = NEW.uploaded_by
    ) THEN
        RAISE EXCEPTION 'Individual review signature required' USING ERRCODE = 'P1E01';
    END IF;
    RETURN NULL;
END;
$function$;
CREATE OR REPLACE FUNCTION public.require_signed_review_decision() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.submission_signatures p WHERE p.snapshot_id = NEW.evidence_snapshot_id
            AND p.contract_id = NEW.contract_id AND p.partner_id = NEW.decided_by
    ) OR (NEW.decision <> 'changes_requested' AND NOT EXISTS (
        SELECT 1 FROM public.final_review_reports r WHERE r.approval_id = NEW.id AND r.snapshot_id = NEW.evidence_snapshot_id
    )) THEN
        RAISE EXCEPTION 'Signed review decision or final report missing' USING ERRCODE = 'P1E01';
    END IF;
    RETURN NULL;
END;
$function$;
-- Constraint triggers are deferred so snapshots, signatures, approvals and reports can commit together.
DROP TRIGGER IF EXISTS contract_requires_signature ON public.contracts;
CREATE CONSTRAINT TRIGGER contract_requires_signature AFTER UPDATE ON public.contracts
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    WHEN (NEW.status = 'escalated' AND OLD.status IS DISTINCT FROM NEW.status)
    EXECUTE FUNCTION public.require_signed_review_transition();
DROP TRIGGER IF EXISTS new_contract_requires_signature ON public.contracts;
CREATE CONSTRAINT TRIGGER new_contract_requires_signature AFTER INSERT ON public.contracts
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.status = 'escalated')
    EXECUTE FUNCTION public.require_signed_review_transition();
DROP TRIGGER IF EXISTS decision_requires_signature ON public.approvals;
CREATE CONSTRAINT TRIGGER decision_requires_signature AFTER INSERT ON public.approvals
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.require_signed_review_decision();

REVOKE ALL ON public.signing_credentials, public.signing_challenges, public.submission_signatures,
    public.final_review_reports, public.review_mail_outbox FROM PUBLIC;
REVOKE ALL ON FUNCTION public.require_signed_review_transition(), public.require_signed_review_decision() FROM PUBLIC;
