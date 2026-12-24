// In-app bug reports and ideas. Any member can send one; the GitHub repo is public, so nothing goes there unread: an
// admin edits the report (names, private details out) and files it as an issue, or dismisses it. The issue carries only
// what the admin wrote, never the author's email or the page.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { audit } from "./egress";
import { newId } from "./ulid";

const KINDS = ["bug", "idea"];
const MAX_BODY = 4000, MAX_TITLE = 80, MAX_ISSUE = 8000;
const PAGE_RE = /^#\/\S{0,200}$/;
const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null);

export const feedbackApi = new Hono<HEnv>();

feedbackApi.post("/feedback", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const body = str(b?.body, MAX_BODY);
  if (!KINDS.includes(b?.kind) || !body) return c.json({ error: "invalid body" }, 400);
  const page = typeof b.page === "string" && PAGE_RE.test(b.page) ? b.page : null;
  const id = newId();
  await c.env.DB.prepare("INSERT INTO feedback (id, kind, body, page, author_email, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, b.kind, body, page, c.get("email"), Date.now()).run();
  return c.json({ id });
});

export const feedbackAdmin = new Hono<HEnv>();

feedbackAdmin.use("*", async (c, next) => {
  if (c.get("role") !== "admin") return c.json({ error: "forbidden" }, 403);
  await next();
});

feedbackAdmin.get("/feedback", async (c) => {
  const db = c.env.DB;
  const [fresh, handled] = await Promise.all([
    db.prepare("SELECT * FROM feedback WHERE status = 'new' ORDER BY created_at DESC").all(),
    db.prepare("SELECT * FROM feedback WHERE status != 'new' ORDER BY handled_at DESC LIMIT 20").all(),
  ]);
  return c.json({ feedback: [...fresh.results, ...handled.results], github: !!c.env.GITHUB_TOKEN });
});

const newReport = (db: D1Database, id: string) =>
  db.prepare("SELECT kind FROM feedback WHERE id = ? AND status = 'new'").bind(id).first<{ kind: string }>();

feedbackAdmin.post("/feedback/:id/file", async (c) => {
  const id = c.req.param("id"), db = c.env.DB;
  const b: any = await c.req.json().catch(() => null);
  const title = str(b?.title, MAX_TITLE), body = str(b?.body, MAX_ISSUE);
  if (!title || !body) return c.json({ error: "invalid body" }, 400);
  const fb = await newReport(db, id);
  if (!fb) return c.json({ error: "not found" }, 404);
  if (!c.env.GITHUB_TOKEN) return c.json({ error: "github_not_configured" }, 503);
  const r = await fetch(`https://api.github.com/repos/${c.env.GITHUB_REPO}/issues`, {
    method: "POST",
    headers: { Authorization: `Bearer ${c.env.GITHUB_TOKEN}`, "User-Agent": "recollect", Accept: "application/vnd.github+json", "Content-Type": "application/json" },
    body: JSON.stringify({ title, body: `${body}\n\n_Filed from the in-app feedback form._`, labels: ["feedback", fb.kind === "bug" ? "bug" : "idea"] }),
  });
  if (!r.ok) return c.json({ error: "github_error", status: r.status }, 502);
  const url = ((await r.json()) as { html_url?: string }).html_url ?? null;
  const me = c.get("email");
  await db.batch([
    db.prepare("UPDATE feedback SET status = 'filed', issue_url = ?, handled_by = ?, handled_at = ? WHERE id = ?").bind(url, me, Date.now(), id),
    audit(db, me, "feedback_file", "feedback", id, { issue_url: url }),
  ]);
  return c.json({ issue_url: url });
});

feedbackAdmin.post("/feedback/:id/dismiss", async (c) => {
  const id = c.req.param("id"), db = c.env.DB, me = c.get("email");
  if (!(await newReport(db, id))) return c.json({ error: "not found" }, 404);
  await db.batch([
    db.prepare("UPDATE feedback SET status = 'dismissed', handled_by = ?, handled_at = ? WHERE id = ?").bind(me, Date.now(), id),
    audit(db, me, "feedback_dismiss", "feedback", id),
  ]);
  return c.json({ ok: true });
});
