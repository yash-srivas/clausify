-- Existing outbox history and delivery timestamps remain intact.
ALTER TABLE public.review_mail_outbox
    ADD COLUMN IF NOT EXISTS relay_claimed_at timestamptz,
    ADD COLUMN IF NOT EXISTS relay_error text;
