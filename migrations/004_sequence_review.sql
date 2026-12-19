-- AI-written sequences (for people without a company) must be reviewed before the campaign can launch.
ALTER TABLE campaigns ADD COLUMN sequence_review TEXT NOT NULL DEFAULT 'approved'
  CHECK (sequence_review IN ('pending', 'approved'));
ALTER TABLE campaigns ADD COLUMN sequence_approved_at TIMESTAMPTZ;
