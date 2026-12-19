-- AI outreach: briefs, smart imports, company research with human review,
-- personalised emails with human review, and a background job queue.

-- What you are marketing. The AI uses this for research and writing.
CREATE TABLE briefs (
  id            SERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  product       TEXT NOT NULL DEFAULT '',   -- what you sell
  audience      TEXT NOT NULL DEFAULT '',   -- who it is for
  goal          TEXT NOT NULL DEFAULT '',   -- what you want them to do (book a demo...)
  value_props   TEXT NOT NULL DEFAULT '',   -- key benefits / proof
  tone          TEXT NOT NULL DEFAULT 'Friendly, short and professional',
  website       TEXT NOT NULL DEFAULT '',
  extra         TEXT NOT NULL DEFAULT '',   -- anything else (things to avoid...)
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per uploaded file
CREATE TABLE imports (
  id               SERIAL PRIMARY KEY,
  filename         TEXT NOT NULL,
  brief_id         INT REFERENCES briefs(id) ON DELETE SET NULL,
  mapping          JSONB NOT NULL DEFAULT '{}'::jsonb,
  summary          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Companies found in your lists, researched by AI, reviewed by you
CREATE TABLE companies (
  id               SERIAL PRIMARY KEY,
  name             TEXT NOT NULL,
  domain           TEXT,
  website          TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'new'
                   CHECK (status IN ('new','queued','researching','review','approved','rejected','failed')),
  brief_id         INT REFERENCES briefs(id) ON DELETE SET NULL,
  research         JSONB,            -- current version (yours, after edits)
  ai_research      JSONB,            -- what the AI originally produced
  sources          JSONB NOT NULL DEFAULT '[]'::jsonb,
  edited           BOOLEAN NOT NULL DEFAULT FALSE,
  error            TEXT,
  researched_at    TIMESTAMPTZ,
  reviewed_at      TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX companies_domain_uniq ON companies (lower(domain)) WHERE domain IS NOT NULL;
CREATE UNIQUE INDEX companies_name_nodomain_uniq ON companies (lower(name)) WHERE domain IS NULL;
CREATE INDEX companies_status_idx ON companies (status);

ALTER TABLE contacts ADD COLUMN company_id INT REFERENCES companies(id) ON DELETE SET NULL;
ALTER TABLE contacts ADD COLUMN import_id INT REFERENCES imports(id) ON DELETE SET NULL;
CREATE INDEX contacts_company_idx ON contacts (company_id);

-- Personalised email set (first email + follow-ups) for one contact, reviewed by you
CREATE TABLE contact_drafts (
  id               SERIAL PRIMARY KEY,
  contact_id       INT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  company_id       INT REFERENCES companies(id) ON DELETE SET NULL,
  brief_id         INT NOT NULL REFERENCES briefs(id) ON DELETE CASCADE,
  status           TEXT NOT NULL DEFAULT 'queued'
                   CHECK (status IN ('queued','writing','review','approved','rejected','failed')),
  steps            JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [{subject, body}] current (after edits)
  ai_steps         JSONB NOT NULL DEFAULT '[]'::jsonb,   -- original AI version
  edited           BOOLEAN NOT NULL DEFAULT FALSE,
  error            TEXT,
  generated_at     TIMESTAMPTZ,
  reviewed_at      TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (contact_id, brief_id)
);
CREATE INDEX contact_drafts_status_idx ON contact_drafts (status);

-- Background AI work (research a company, write emails for a contact)
CREATE TABLE ai_jobs (
  id             BIGSERIAL PRIMARY KEY,
  type           TEXT NOT NULL CHECK (type IN ('research_company','write_emails')),
  ref_id         INT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
  attempts       INT NOT NULL DEFAULT 0,
  error          TEXT,
  input_tokens   INT NOT NULL DEFAULT 0,
  output_tokens  INT NOT NULL DEFAULT 0,
  search_calls   INT NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at     TIMESTAMPTZ,
  finished_at    TIMESTAMPTZ
);
CREATE INDEX ai_jobs_queue_idx ON ai_jobs (status, created_at);

-- Campaign types: 'standard' = one sequence for everyone, 'personalized' = each contact's approved AI emails
ALTER TABLE campaigns ADD COLUMN kind TEXT NOT NULL DEFAULT 'standard' CHECK (kind IN ('standard','personalized'));
ALTER TABLE campaigns ADD COLUMN brief_id INT REFERENCES briefs(id) ON DELETE SET NULL;
