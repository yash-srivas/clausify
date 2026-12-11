-- Apply after migration 010 to the same role that processes the review outbox.
GRANT UPDATE (relay_claimed_at, relay_error) ON public.review_mail_outbox TO :"runtime_role";
