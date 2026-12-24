-- AI list analysis: LinkedIn per contact, website crawl per company, person research per draft.
-- Additive only: existing rows keep working unchanged (new columns have safe defaults).
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS linkedin TEXT NOT NULL DEFAULT '';
ALTER TABLE companies ADD COLUMN IF NOT EXISTS crawl JSONB;               -- pages read from their website, tools seen, links
ALTER TABLE contact_drafts ADD COLUMN IF NOT EXISTS person_research JSONB; -- what the AI found about the person (public info)
ALTER TABLE contact_drafts ADD COLUMN IF NOT EXISTS person_sources JSONB NOT NULL DEFAULT '[]'::jsonb;
