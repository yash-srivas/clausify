-- Apply after 005 to the restricted application login. Checkpoint publisher grants stay unchanged.
GRANT SELECT, INSERT ON public.signing_credentials, public.signing_challenges, public.submission_signatures,
    public.final_review_reports, public.review_mail_outbox TO :"runtime_role";
GRANT UPDATE (attempts, consumed_at) ON public.signing_challenges TO :"runtime_role";
GRANT UPDATE (attempts, next_attempt_at, delivered_at) ON public.review_mail_outbox TO :"runtime_role";
