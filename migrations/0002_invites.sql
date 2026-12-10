-- Invite links emailed by the director. Opening one signs that email in.
CREATE TABLE IF NOT EXISTS invite_links (
  token_hash  TEXT PRIMARY KEY,
  email       TEXT NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS invite_links_email ON invite_links(email);
