ALTER TABLE public.findings
    ADD COLUMN IF NOT EXISTS original_suggested_rewrite text,
    ADD COLUMN IF NOT EXISTS associate_replacement text,
    ADD COLUMN IF NOT EXISTS associate_edited_by uuid REFERENCES public.users(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS associate_edited_at timestamptz,
    ADD COLUMN IF NOT EXISTS associate_edit_revision bigint;

DO $migration$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                   WHERE conrelid = 'public.findings'::regclass AND conname = 'findings_manual_clause_complete') THEN
        ALTER TABLE public.findings ADD CONSTRAINT findings_manual_clause_complete CHECK (
            (associate_replacement IS NULL AND associate_edited_by IS NULL
             AND associate_edited_at IS NULL AND associate_edit_revision IS NULL)
            OR
            (associate_replacement IS NOT NULL AND octet_length(associate_replacement) BETWEEN 1 AND 16000
             AND associate_edited_by IS NOT NULL AND associate_edited_at IS NOT NULL
             AND associate_edit_revision IS NOT NULL AND associate_edit_revision > 0)
        );
    END IF;
END;
$migration$;

-- Extend new snapshots at insert time so the existing preview and commit use the same canonical bytes.
-- Existing snapshots are untouched. Findings without rewrite history retain their prior format and digest.
CREATE OR REPLACE FUNCTION public.freeze_finding_rewrite_history() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $function$
DECLARE payload jsonb; enriched jsonb;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.findings f WHERE f.contract_id = NEW.contract_id
                   AND (f.associate_replacement IS NOT NULL OR f.original_suggested_rewrite IS NOT NULL)) THEN
        RETURN NEW;
    END IF;
    payload := convert_from(NEW.canonical_bytes, 'UTF8')::jsonb;
    SELECT coalesce(jsonb_agg(
        item
        || CASE WHEN f.original_suggested_rewrite IS NOT NULL
                THEN jsonb_build_object('original_suggested_rewrite', f.original_suggested_rewrite)
                ELSE '{}'::jsonb END
        || CASE WHEN f.associate_replacement IS NOT NULL THEN jsonb_build_object(
            'associate_replacement', f.associate_replacement,
            'associate_edited_by', f.associate_edited_by,
            'associate_editor_name', editor.name,
            'associate_edited_at', to_char(f.associate_edited_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            'associate_edit_revision', f.associate_edit_revision::text
        ) ELSE '{}'::jsonb END ORDER BY ord), '[]'::jsonb) INTO enriched
    FROM jsonb_array_elements(payload->'findings') WITH ORDINALITY AS elements(item, ord)
    LEFT JOIN public.findings f ON f.id = (item->>'id')::uuid AND f.contract_id = NEW.contract_id
    LEFT JOIN public.users editor ON editor.id = f.associate_edited_by;
    NEW.canonical_bytes := convert_to(public.evidence_canonical_v1(jsonb_set(payload, '{findings}', enriched)), 'UTF8');
    NEW.snapshot_hash := public.digest(NEW.canonical_bytes, 'sha256');
    RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.freeze_finding_rewrite_history() FROM PUBLIC;

DROP TRIGGER IF EXISTS freeze_finding_rewrite_history ON public.evidence_snapshots;
CREATE TRIGGER freeze_finding_rewrite_history BEFORE INSERT ON public.evidence_snapshots
    FOR EACH ROW EXECUTE FUNCTION public.freeze_finding_rewrite_history();
