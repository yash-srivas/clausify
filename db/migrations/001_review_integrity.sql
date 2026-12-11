ALTER TABLE contracts
    ADD COLUMN IF NOT EXISTS review_revision bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS analysis_ingested_fingerprint text;
