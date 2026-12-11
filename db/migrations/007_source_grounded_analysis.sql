-- New analyses carry explicit source states. Existing rows and signed snapshot bytes are preserved.
ALTER TABLE public.contracts ADD COLUMN IF NOT EXISTS analysis_context jsonb;
ALTER TABLE public.findings ADD COLUMN IF NOT EXISTS analysis_evidence jsonb,
    ALTER COLUMN page DROP NOT NULL, ALTER COLUMN risk_level DROP NOT NULL;
DO $migration$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid='public.findings'::regclass
                   AND conname='findings_source_state') THEN
        ALTER TABLE public.findings ADD CONSTRAINT findings_source_state CHECK ((
            (analysis_evidence IS NULL AND risk_level IS NOT NULL AND page IS NOT NULL)
            OR ((analysis_evidence->>'status') = 'CONFIRMED_FINDING' AND verified
                AND risk_level IS NOT NULL AND page > 0 AND page IS NOT NULL AND text_span <> '')
            OR ((analysis_evidence->>'status') IN ('SOURCE_REVIEW_REQUIRED','NOT_FOUND','NOT_APPLICABLE')
                AND risk_level IS NULL
                AND ((page IS NULL AND text_span = '' AND NOT verified)
                    OR (page IS NOT NULL AND page > 0 AND text_span <> '' AND verified)))
        ) IS TRUE);
    END IF;
END;
$migration$;

CREATE OR REPLACE FUNCTION public.freeze_finding_source_evidence() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $function$
DECLARE snapshot jsonb; enriched jsonb;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.findings WHERE contract_id=NEW.contract_id AND analysis_evidence IS NOT NULL) THEN
        RETURN NEW;
    END IF;
    snapshot := convert_from(NEW.canonical_bytes, 'UTF8')::jsonb;
    SELECT coalesce(jsonb_agg(item || CASE WHEN f.analysis_evidence IS NULL THEN '{}'::jsonb
             ELSE jsonb_build_object('analysis_evidence', f.analysis_evidence) END ORDER BY ord), '[]'::jsonb)
      INTO enriched
      FROM jsonb_array_elements(snapshot->'findings') WITH ORDINALITY AS rows(item, ord)
      LEFT JOIN public.findings f ON f.id=(item->>'id')::uuid AND f.contract_id=NEW.contract_id;
    NEW.canonical_bytes := convert_to(public.evidence_canonical_v1(jsonb_set(snapshot,'{findings}',enriched)),'UTF8');
    NEW.snapshot_hash := public.digest(NEW.canonical_bytes,'sha256');
    RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.freeze_finding_source_evidence() FROM PUBLIC;
DROP TRIGGER IF EXISTS freeze_finding_source_evidence ON public.evidence_snapshots;
CREATE TRIGGER freeze_finding_source_evidence BEFORE INSERT ON public.evidence_snapshots
    FOR EACH ROW EXECUTE FUNCTION public.freeze_finding_source_evidence();
