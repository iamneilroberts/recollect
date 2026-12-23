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
}
