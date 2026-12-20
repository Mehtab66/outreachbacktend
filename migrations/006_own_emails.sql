-- Write every email yourself, per contact.
-- 'manual' campaigns: the sequence only sets timing; each contact's emails are written by hand.
-- Any campaign: a contact can get their own version of some or all steps (empty = use the template).
ALTER TABLE campaigns DROP CONSTRAINT IF EXISTS campaigns_kind_check;
ALTER TABLE campaigns ADD CONSTRAINT campaigns_kind_check CHECK (kind IN ('standard','personalized','manual'));

ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS custom_steps JSONB NOT NULL DEFAULT '[]'::jsonb; -- [{subject, body} | null] by step
ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS waiting_for_emails BOOLEAN NOT NULL DEFAULT FALSE; -- paused because an email wasn't written yet
