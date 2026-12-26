-- Requests to join and invite links. Anyone can sign in through Cloudflare Access; the users table decides who is family.
-- join_requests: one row per email (the one Access verified, never one typed in), so asking again updates it.
-- invited_by: the inviting member's email, looked up from their invite code; the code itself is not kept here.
-- An approved or declined row stays as history.
CREATE TABLE join_requests (
  email           TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  relation        TEXT NOT NULL,
  relation_detail TEXT,
  message         TEXT,
  invited_by      TEXT,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined')),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  decided_by      TEXT,
  decided_at      INTEGER
);
CREATE INDEX join_requests_status ON join_requests (status, created_at);

-- One random code per member, made the first time they open the invite button; removed with the member.
CREATE TABLE invite_codes (
  code       TEXT PRIMARY KEY,
  email      TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
