-- Cold outreach system: initial schema
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Sending inboxes (Google Workspace, Zoho, any SMTP/IMAP provider)
CREATE TABLE mailboxes (
  id                 SERIAL PRIMARY KEY,
  name               TEXT NOT NULL,
  email              TEXT NOT NULL UNIQUE,
  from_name          TEXT NOT NULL DEFAULT '',
  signature          TEXT NOT NULL DEFAULT '',
  smtp_host          TEXT NOT NULL,
  smtp_port          INT  NOT NULL DEFAULT 465,
  smtp_secure        BOOLEAN NOT NULL DEFAULT TRUE,
  smtp_user          TEXT NOT NULL,
  smtp_pass_enc      TEXT NOT NULL,
  imap_host          TEXT NOT NULL,
  imap_port          INT  NOT NULL DEFAULT 993,
  imap_secure        BOOLEAN NOT NULL DEFAULT TRUE,
  imap_user          TEXT NOT NULL,
  imap_pass_enc      TEXT NOT NULL,
  daily_limit        INT  NOT NULL DEFAULT 40,
  min_gap_seconds    INT  NOT NULL DEFAULT 120,
  ramp_enabled       BOOLEAN NOT NULL DEFAULT TRUE,   -- gradual warm-up of daily volume
  ramp_start         INT  NOT NULL DEFAULT 10,
  ramp_step          INT  NOT NULL DEFAULT 5,
  is_active          BOOLEAN NOT NULL DEFAULT TRUE,
  last_sent_at       TIMESTAMPTZ,
  next_available_at  TIMESTAMPTZ,
  imap_last_uid      BIGINT NOT NULL DEFAULT 0,
  imap_uidvalidity   TEXT,
  last_sync_at       TIMESTAMPTZ,
  last_error         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- People you email
CREATE TABLE contacts (
  id               SERIAL PRIMARY KEY,
  email            TEXT NOT NULL,
  first_name       TEXT NOT NULL DEFAULT '',
  last_name        TEXT NOT NULL DEFAULT '',
  company          TEXT NOT NULL DEFAULT '',
  title            TEXT NOT NULL DEFAULT '',
  website          TEXT NOT NULL DEFAULT '',
  phone            TEXT NOT NULL DEFAULT '',
  custom           JSONB NOT NULL DEFAULT '{}'::jsonb,
  tags             TEXT[] NOT NULL DEFAULT '{}',
  unsubscribed_at  TIMESTAMPTZ,
  bounced_at       TIMESTAMPTZ,
  soft_bounces     INT NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX contacts_email_uniq ON contacts (lower(email));
CREATE INDEX contacts_tags_idx ON contacts USING GIN (tags);

CREATE TABLE campaigns (
  id                   SERIAL PRIMARY KEY,
  name                 TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','paused','completed')),
  timezone             TEXT NOT NULL DEFAULT 'UTC',
  send_days            INT[] NOT NULL DEFAULT '{1,2,3,4,5}',  -- 0=Sun .. 6=Sat
  start_hour           INT NOT NULL DEFAULT 9,
  end_hour             INT NOT NULL DEFAULT 17,
  track_opens          BOOLEAN NOT NULL DEFAULT TRUE,
  track_clicks         BOOLEAN NOT NULL DEFAULT TRUE,
  stop_on_reply        BOOLEAN NOT NULL DEFAULT TRUE,
  include_unsubscribe  BOOLEAN NOT NULL DEFAULT TRUE,
  unsubscribe_text     TEXT NOT NULL DEFAULT 'Not interested? Unsubscribe',
  max_bounce_rate      NUMERIC NOT NULL DEFAULT 5,
  paused_reason        TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE campaign_mailboxes (
  campaign_id INT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  mailbox_id  INT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  PRIMARY KEY (campaign_id, mailbox_id)
);

-- The sequence: step 1 = first email, steps 2..n = follow-ups
CREATE TABLE sequence_steps (
  id            SERIAL PRIMARY KEY,
  campaign_id   INT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  step_number   INT NOT NULL,
  delay_days    INT NOT NULL DEFAULT 3,       -- days after previous step (step 1: after enrolment)
  subject       TEXT NOT NULL DEFAULT '',
  body          TEXT NOT NULL DEFAULT '',
  thread_reply  BOOLEAN NOT NULL DEFAULT TRUE, -- send follow-up as "Re:" in the same thread
  UNIQUE (campaign_id, step_number)
);

-- A contact's journey through one campaign
CREATE TABLE enrollments (
  id                 SERIAL PRIMARY KEY,
  campaign_id        INT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  contact_id         INT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  mailbox_id         INT REFERENCES mailboxes(id) ON DELETE SET NULL,
  status             TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active','paused','replied','bounced','unsubscribed','completed','failed','stopped')),
  current_step       INT NOT NULL DEFAULT 0,   -- last step sent
  next_send_at       TIMESTAMPTZ,
  first_subject      TEXT,
  fail_count         INT NOT NULL DEFAULT 0,
  last_sent_at       TIMESTAMPTZ,
  replied_at         TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, contact_id)
);
CREATE INDEX enrollments_due_idx ON enrollments (campaign_id, status, next_send_at);
CREATE INDEX enrollments_contact_idx ON enrollments (contact_id);

-- Every email sent
CREATE TABLE messages (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id      INT REFERENCES enrollments(id) ON DELETE CASCADE,
  campaign_id        INT REFERENCES campaigns(id) ON DELETE CASCADE,
  contact_id         INT REFERENCES contacts(id) ON DELETE CASCADE,
  mailbox_id         INT REFERENCES mailboxes(id) ON DELETE SET NULL,
  step_number        INT NOT NULL,
  message_id_header  TEXT NOT NULL UNIQUE,
  to_email           TEXT NOT NULL,
  subject            TEXT NOT NULL,
  body_html          TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','bounced','failed')),
  error              TEXT,
  sent_at            TIMESTAMPTZ,
  open_count         INT NOT NULL DEFAULT 0,
  first_opened_at    TIMESTAMPTZ,
  last_opened_at     TIMESTAMPTZ,
  click_count        INT NOT NULL DEFAULT 0,
  first_clicked_at   TIMESTAMPTZ,
  replied_at         TIMESTAMPTZ,
  bounced_at         TIMESTAMPTZ,
  bounce_type        TEXT,
  bounce_reason      TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX messages_enrollment_idx ON messages (enrollment_id);
CREATE INDEX messages_mailbox_sent_idx ON messages (mailbox_id, sent_at);
CREATE INDEX messages_to_idx ON messages (lower(to_email));

-- Raw activity log: sent, open, click, reply, auto_reply, bounce, soft_bounce, unsubscribe, failed
CREATE TABLE events (
  id             BIGSERIAL PRIMARY KEY,
  type           TEXT NOT NULL,
  message_id     UUID REFERENCES messages(id) ON DELETE CASCADE,
  enrollment_id  INT REFERENCES enrollments(id) ON DELETE CASCADE,
  campaign_id    INT REFERENCES campaigns(id) ON DELETE CASCADE,
  contact_id     INT REFERENCES contacts(id) ON DELETE CASCADE,
  meta           JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip             TEXT,
  user_agent     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX events_created_idx ON events (created_at DESC);
CREATE INDEX events_campaign_idx ON events (campaign_id, type, created_at);
CREATE INDEX events_contact_idx ON events (contact_id, created_at);

-- Replies pulled from the inboxes
CREATE TABLE replies (
  id                 SERIAL PRIMARY KEY,
  mailbox_id         INT REFERENCES mailboxes(id) ON DELETE SET NULL,
  contact_id         INT REFERENCES contacts(id) ON DELETE CASCADE,
  enrollment_id      INT REFERENCES enrollments(id) ON DELETE SET NULL,
  message_id         UUID REFERENCES messages(id) ON DELETE SET NULL,
  campaign_id        INT REFERENCES campaigns(id) ON DELETE SET NULL,
  from_email         TEXT NOT NULL,
  subject            TEXT NOT NULL DEFAULT '',
  body_text          TEXT NOT NULL DEFAULT '',
  is_auto_reply      BOOLEAN NOT NULL DEFAULT FALSE,
  is_read            BOOLEAN NOT NULL DEFAULT FALSE,
  received_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX replies_received_idx ON replies (received_at DESC);

-- Dedupe for processed inbound mail
CREATE TABLE inbound_log (
  mailbox_id         INT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  message_id_header  TEXT NOT NULL,
  kind               TEXT NOT NULL,
  processed_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (mailbox_id, message_id_header)
);
