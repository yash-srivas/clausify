-- Allow Partner decision signing challenges alongside Associate enrollment and submission challenges.
ALTER TABLE public.signing_challenges DROP CONSTRAINT IF EXISTS signing_challenges_purpose_check;
ALTER TABLE public.signing_challenges
    ADD CONSTRAINT signing_challenges_purpose_check CHECK (purpose IN ('enroll', 'submit', 'decision'));
