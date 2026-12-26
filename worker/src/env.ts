export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  ASSETS: Fetcher;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  AGENT_CLIENT_ID: string;
  AGENT_KEY: string;
  /** Overnight re-check window in UTC hours, "start-end" (e.g. "7-12"); unset or empty = off (#39). */
  BACKFILL_HOURS_UTC?: string;
  /** "owner/repo" that admin-approved feedback is filed to as GitHub issues. */
  GITHUB_REPO: string;
  /** Secret; unset = filing feedback answers 503 github_not_configured. */
  GITHUB_TOKEN?: string;
  /** Secret; unset = emails go to the log sender (notify.ts). */
  RESEND_API_KEY?: string;
  /** The From of notification emails, e.g. "Recollect <notify@recollect.family>". */
  NOTIFY_FROM?: string;
  /** IANA time zone for a user's daily digest when none is known for them. */
  NOTIFY_TZ?: string;
  /** Secrets (scripts/vapid-keys.sh): url-safe base64 raw P-256 public key and private scalar. Unset = no push. */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  /** Who runs this push sender, sent to push services: a URL, never an email (the repo is public). */
  VAPID_SUBJECT?: string;
}
