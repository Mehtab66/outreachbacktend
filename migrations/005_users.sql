-- Accounts: one super admin (view-only on user data, manages accounts) and regular users (run campaigns).
CREATE TABLE users (
  id                    SERIAL PRIMARY KEY,
  email                 TEXT NOT NULL,
  name                  TEXT NOT NULL DEFAULT '',
  password_hash         TEXT NOT NULL,
  role                  TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('super_admin', 'user')),
  is_active             BOOLEAN NOT NULL DEFAULT TRUE,
  must_change_password  BOOLEAN NOT NULL DEFAULT FALSE,
  created_by            INT REFERENCES users(id) ON DELETE SET NULL,
  last_login_at         TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_uniq ON users (lower(email));

-- Every piece of data belongs to one user
ALTER TABLE mailboxes      ADD COLUMN user_id INT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE contacts       ADD COLUMN user_id INT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE campaigns      ADD COLUMN user_id INT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE briefs         ADD COLUMN user_id INT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE companies      ADD COLUMN user_id INT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE imports        ADD COLUMN user_id INT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE contact_drafts ADD COLUMN user_id INT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE enrollments    ADD COLUMN user_id INT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE messages       ADD COLUMN user_id INT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE events         ADD COLUMN user_id INT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE replies        ADD COLUMN user_id INT REFERENCES users(id) ON DELETE CASCADE;

CREATE INDEX mailboxes_user_idx ON mailboxes (user_id);
CREATE INDEX contacts_user_idx ON contacts (user_id);
CREATE INDEX campaigns_user_idx ON campaigns (user_id);
CREATE INDEX briefs_user_idx ON briefs (user_id);
CREATE INDEX companies_user_idx ON companies (user_id);
CREATE INDEX contact_drafts_user_idx ON contact_drafts (user_id);
CREATE INDEX messages_user_idx ON messages (user_id, created_at);
CREATE INDEX events_user_idx ON events (user_id, created_at DESC);
CREATE INDEX replies_user_idx ON replies (user_id, received_at DESC);

-- Emails and company domains are unique per user, not across the whole system
ALTER TABLE mailboxes DROP CONSTRAINT IF EXISTS mailboxes_email_key;
CREATE UNIQUE INDEX mailboxes_user_email_uniq ON mailboxes (user_id, lower(email));
DROP INDEX IF EXISTS contacts_email_uniq;
CREATE UNIQUE INDEX contacts_user_email_uniq ON contacts (user_id, lower(email));
DROP INDEX IF EXISTS companies_domain_uniq;
DROP INDEX IF EXISTS companies_name_nodomain_uniq;
CREATE UNIQUE INDEX companies_user_domain_uniq ON companies (user_id, lower(domain)) WHERE domain IS NOT NULL;
CREATE UNIQUE INDEX companies_user_name_nodomain_uniq ON companies (user_id, lower(name)) WHERE domain IS NULL;

-- Rows created by the background workers (messages, events, replies...) inherit their owner automatically,
-- so the sending/inbox code doesn't need to know about users.
CREATE OR REPLACE FUNCTION fill_user_id() RETURNS trigger AS $$
BEGIN
  IF NEW.user_id IS NULL AND TG_TABLE_NAME IN ('enrollments', 'messages', 'events', 'replies') THEN
    IF NEW.campaign_id IS NOT NULL THEN
      SELECT user_id INTO NEW.user_id FROM campaigns WHERE id = NEW.campaign_id;
    END IF;
  END IF;
  IF NEW.user_id IS NULL THEN
    IF NEW.contact_id IS NOT NULL THEN
      SELECT user_id INTO NEW.user_id FROM contacts WHERE id = NEW.contact_id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER enrollments_fill_user BEFORE INSERT ON enrollments FOR EACH ROW EXECUTE FUNCTION fill_user_id();
CREATE TRIGGER messages_fill_user BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION fill_user_id();
CREATE TRIGGER events_fill_user BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION fill_user_id();
CREATE TRIGGER replies_fill_user BEFORE INSERT ON replies FOR EACH ROW EXECUTE FUNCTION fill_user_id();
CREATE TRIGGER contact_drafts_fill_user BEFORE INSERT ON contact_drafts FOR EACH ROW EXECUTE FUNCTION fill_user_id();
