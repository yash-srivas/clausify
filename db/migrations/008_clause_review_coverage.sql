-- Extend the recorded analysis state for future findings. Existing rows are unchanged.
ALTER TABLE public.findings DROP CONSTRAINT IF EXISTS findings_source_state;
ALTER TABLE public.findings ADD CONSTRAINT findings_source_state CHECK ((
    (analysis_evidence IS NULL AND risk_level IS NOT NULL AND page IS NOT NULL)
    OR ((analysis_evidence->>'status') = 'CONFIRMED_FINDING' AND verified
        AND risk_level IS NOT NULL AND page IS NOT NULL AND page > 0 AND text_span <> '')
    OR ((analysis_evidence->>'status') IN ('SATISFACTORY_REVIEW','OBSERVATION') AND verified
        AND risk_level IS NULL AND page IS NOT NULL AND page > 0 AND text_span <> '')
    OR ((analysis_evidence->>'status') IN ('SOURCE_REVIEW_REQUIRED','NOT_FOUND','NOT_APPLICABLE')
        AND risk_level IS NULL
        AND ((page IS NULL AND text_span = '' AND NOT verified)
             OR (page IS NOT NULL AND page > 0 AND text_span <> '' AND verified)))
) IS TRUE);
