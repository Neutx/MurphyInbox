-- App passwords: per-device passwords for IMAP and SMTP clients (Gmail, Outlook, Apple Mail,
-- Thunderbird), which can't do two-factor sign-in. Each is 16 random letters (about 75 bits), so a
-- plain SHA-256 is enough to store it, and a login finds it by hash instead of trying each one.
-- (Folder listings for the IMAP bridge need no new index: they walk threads_folder, threads_sent
-- or threads_drafts, then messages_thread.)
CREATE TABLE app_passwords (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,      -- SHA-256 hex of the password without spaces
  created_at INTEGER NOT NULL,
  last_used_at INTEGER            -- written at most once an hour
);
CREATE INDEX app_passwords_user ON app_passwords (user_id);
