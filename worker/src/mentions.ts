// @mentions in comments. A mention is kept in the comment's text as a token, @[Kat](u:12): where the name goes and the
// member it points at, by users.id (no email in the text). The app shows the member's name as it is now, so renaming a
// person or relinking an account never breaks an old comment. Who is told comes from comment_mentions (0040), written
// with the comment from the tokens the server checked: only users, at most MAX_MENTIONS per comment.

export const MAX_MENTIONS = 10;
/** A comment's stored text, tokens and all; the limit people see (MAX_COMMENT) counts tokens as plain "@Name". */
export const MAX_STORED = 2000;
const MENTION_RE = /@\[([^\]\n]{1,100})\]\(u:(\d{1,12})\)/g;

/** The text with each mention as plain "@Name": for previews, Activity quotes, pushes, and the photo's note. */
export const plainMentions = (text: string) => text.replace(MENTION_RE, (_m, label: string) => `@${label}`);

/**
 * Keep the tokens that point at a user, at most MAX_MENTIONS different users; any other token becomes plain "@Name".
 * Returns the text to store and the ids kept.
 */
export async function withMentions(db: D1Database, text: string): Promise<{ text: string; ids: number[] }> {
  const asked = [...new Set([...text.matchAll(MENTION_RE)].map((m) => Number(m[2])))];
  if (!asked.length) return { text, ids: [] };
  const { results } = await db.prepare("SELECT id FROM users WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(asked)).all<{ id: number }>();
  const users = new Set(results.map((r) => r.id));
  const ids = asked.filter((id) => users.has(id)).slice(0, MAX_MENTIONS);
  return { text: text.replace(MENTION_RE, (m, label: string, id: string) => (ids.includes(Number(id)) ? m : `@${label}`)), ids };
}
