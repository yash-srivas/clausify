-- Structured comparison for versioned, internal playbooks. Legacy templates keep their existing format.
ALTER TABLE public.templates ADD COLUMN IF NOT EXISTS playbook_profile jsonb;
ALTER TABLE public.template_clauses ADD COLUMN IF NOT EXISTS comparison jsonb;
