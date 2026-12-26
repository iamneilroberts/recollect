import { useCallback, useEffect, useState } from "react";
import { api, day, plural, useMe, type Origin, type Removal, type Share, type VisitorComment } from "./api";
import { fieldLabel, fmt } from "./Details";

/** "From a shared album · Visitor: Pat": what a visitor to a share link said, never a family member's word. */
export function VisitorTag({ o, short, ok }: { o: Pick<Origin, "visitor" | "share_title">; short?: boolean; ok?: boolean }) {
  return (
    <span className="src visitor" title={o.share_title ? `Left on the shared link “${o.share_title}”` : "Left on a shared link"}>
      {short ? "" : "From a shared album · "}Visitor: {o.visitor}{ok ? " ✓" : ""}
    </span>
  );
}

const STATE_WORDS: Record<string, string> = { waiting: "to check", confirmed: "confirmed", "turned down": "turned down", replaced: "replaced", shown: "shown" };

/** The facts read from a comment, the two date ends as one line. */
function factLines(c: VisitorComment) {
  const lines: { key: string; label: string; text: string; state: string }[] = [];
  const lo = c.facts.find((f) => f.field === "date_earliest"), hi = c.facts.find((f) => f.field === "date_latest");
  for (const f of c.facts) {
    if (f.field === "date_latest" && lo) continue;
    const date = f.field === "date_earliest" || f.field === "date_latest";
    lines.push({
      key: String(f.assertion_id), label: date ? "Date" : fieldLabel(f.field),
      text: date ? fmt("date", [lo?.value ?? null, hi?.value ?? null]) : fmt(f.field, f.value), state: f.state,
    });
  }
  return lines;
}

function ago(ms: number) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 60) return m < 1 ? "just now" : `${m} min ago`;
  return m < 1440 ? `${Math.round(m / 60)} h ago` : day(ms);
}

/** "Removed. 4 changes taken back." with Undo, for 8 seconds. */
export function UndoToast({ r, onUndo, onClose }: { r: Removal; onUndo: () => void; onClose: () => void }) {
  useEffect(() => { const t = setTimeout(onClose, 8000); return () => clearTimeout(t); }, [r, onClose]);
  const what = r.removed === 1 ? "Removed" : `${plural(r.removed, "comment")} removed`;
  const facts = r.withdrawn ? `, ${plural(r.withdrawn, "change")} taken back` : "";
  const kept = r.kept_confirmed ? `, ${r.kept_confirmed} confirmed kept` : "";
  return (
    <div className="ftoast vtoast" role="status">
      <span>{what}{facts}{kept}.</span>
      <button className="linkish" onClick={onUndo}>Undo</button>
    </div>
  );
}

/** Remove, Undo and turn-off actions for visitor comments, shared by the photo and the share link lists. */
function useRemoval(onChanged: () => void | Promise<void>) {
  const [toast, setToast] = useState<Removal | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const run = async <T,>(fn: () => Promise<T>, fail: string) => {
    setBusy(true);
    try { const r = await fn(); setErr(""); await onChanged(); return r; } catch (e) { setErr(`${fail} (${(e as Error).message})`); return null; } finally { setBusy(false); }
  };
  const undo = async () => {
    const r = toast;
    setToast(null);
    if (r) await run(() => api("POST", "/api/share-comments/undo", { removal_id: r.removal_id }), "Could not undo");
  };
  const show = (r: Removal | null) => { if (r) setToast(r); };
  const close = useCallback(() => setToast(null), []);
  return { toast, busy, err, run, show, undo, close };
}

/** Visitors' comments, in their own style: what they said, the facts the app read from it, and one-click remove. */
export function VisitorCommentList({ list, onChanged, inShare }: { list: VisitorComment[]; onChanged: () => void | Promise<void>; inShare?: boolean }) {
  const { toast, busy, err, run, show, undo, close } = useRemoval(onChanged);
  const [asking, setAsking] = useState<string | null>(null);
  const masked = !!useMe()?.masked; // admin tools off: no admin-only removal (#22)

  const remove = async (c: VisitorComment, drop: boolean) => {
    setAsking(null);
    show(await run(() => api<Removal>("POST", `/api/share-comments/${c.id}/remove`, drop ? { drop_confirmed: true } : {}), "Could not remove it"));
  };
  // facts someone confirmed are kept unless the remover chooses otherwise
  const start = (c: VisitorComment) => (c.facts.some((f) => f.state === "confirmed") ? setAsking(c.id) : remove(c, false));
  const turnOff = (c: VisitorComment) =>
    confirm(`Turn off comments on “${c.share_title ?? "this link"}”? Visitors won't see the comment box any more.`) &&
    run(() => api("PATCH", `/api/shares/${c.share_id}/comments`, { allow_comments: false }), "Could not turn comments off");

  return (
    <>
      {list.map((c) => {
        const confirmed = c.facts.filter((f) => f.state === "confirmed").length;
        const waiting = c.facts.some((f) => f.state === "waiting");
        const named = c.people.filter((p) => p.person_id);
        return (
          <div className="comment visitor" key={c.id}>
            <p><VisitorTag o={{ visitor: c.name, share_title: c.share_title }} short={inShare} /></p>
            <p className="sub">{ago(c.created_at)}{inShare ? (c.photo_id ? " · on one photo" : " · on the whole album") : c.share_title ? ` · on the link “${c.share_title}”` : ""}</p>
            <p>{c.text}</p>
            {c.status === "parsing" && <p className="sub">Reading it for names, places and dates…</p>}
            {c.can_parse && (
              <p className="sub">Not read for names, places and dates yet. <button className="linkish" disabled={busy}
                onClick={() => run(() => api("POST", `/api/share-comments/${c.id}/parse`), "Could not start reading it")}>Read it now</button></p>
            )}
            {c.facts.length > 0 && (
              <ul className="vfacts" aria-label="What Recollect read from it">
                {factLines(c).map((l) => (
                  <li key={l.key} className={l.state === "waiting" ? "" : "done"}><span className="dlabel">{l.label}</span> {l.text} <span className="sub">· {STATE_WORDS[l.state]}</span></li>
                ))}
              </ul>
            )}
            {named.length > 0 && (
              <p className="sub">Names in our records: {named.map((p, i) => <span key={p.person_id}>{i > 0 && ", "}<a href={`#/people/${p.person_id}`}>{p.person_name}</a></span>)}</p>
            )}
            <div className="row">
              {waiting && <a className="linkish" href="#/review/changes?from=shared">Check its changes</a>}
              <button className="linkish danger" disabled={busy} onClick={() => start(c)}>Remove this and its changes</button>
              {c.share_open && !inShare && <button className="linkish" disabled={busy} onClick={() => turnOff(c)}>Turn off comments on this link</button>}
            </div>
            {asking === c.id && (
              <div className="vask">
                <p>A family member confirmed {plural(confirmed, "fact")} from this comment. Keep {confirmed === 1 ? "it" : "them"}?</p>
                <div className="row">
                  <button className="big primary" disabled={busy} onClick={() => remove(c, false)}>Keep confirmed, remove the rest</button>
                  {c.can_manage && !masked && <button className="big danger" disabled={busy} onClick={() => remove(c, true)}>Remove everything</button>}
                  <button className="big" disabled={busy} onClick={() => setAsking(null)}>Cancel</button>
                </div>
              </div>
            )}
          </div>
        );
      })}
      {err && <p className="error">{err}</p>}
      {toast && <UndoToast r={toast} onUndo={undo} onClose={close} />}
    </>
  );
}

/** One share link's visitor comments in the share sheet: the on/off switch, the list, and remove all. */
export function ShareVisitorComments({ s, live, onChanged }: { s: Share; live: boolean; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [d, setD] = useState<{ allow_comments: boolean; can_manage: boolean; comments: VisitorComment[] } | null>(null);
  const me = useMe();
  const load = useCallback(async () => {
    setD(await api("GET", `/api/shares/${s.id}/visitor-comments`));
    onChanged();
  }, [s.id, onChanged]);
  const { toast, busy, err, run, show, undo, close } = useRemoval(load);
  useEffect(() => { if (open) load().catch(() => {}); }, [open, load]);

  const toggle = () => run(() => api("PATCH", `/api/shares/${s.id}/comments`, { allow_comments: !s.allow_comments }), "Could not change that");
  const removeAll = async () => {
    const confirmed = d?.comments.reduce((n, c) => n + c.facts.filter((f) => f.state === "confirmed").length, 0) ?? 0;
    if (!confirm(`Remove all ${plural(d?.comments.length ?? s.visitor_comments, "visitor comment")} on this link and the changes they suggested?`)) return;
    const drop = confirmed > 0 && confirm(`${plural(confirmed, "fact")} from them ${confirmed === 1 ? "was" : "were"} confirmed by a family member. Remove ${confirmed === 1 ? "it" : "those"} too? Cancel keeps ${confirmed === 1 ? "it" : "them"}.`);
    show(await run(() => api<Removal>("POST", `/api/shares/${s.id}/visitor-comments/remove`, drop ? { drop_confirmed: true } : {}), "Could not remove them"));
  };

  return (
    <div className="vshare">
      <div className="row">
        {live && (
          <button className={"chip" + (s.allow_comments ? " on" : "")} aria-pressed={s.allow_comments} disabled={busy} onClick={toggle}>
            {s.allow_comments ? "Visitors can comment" : "Comments off"}
          </button>
        )}
        {s.visitor_comments > 0 && <button className="linkish" onClick={() => setOpen(!open)}>{open ? "Hide" : "See"} {plural(s.visitor_comments, "comment")}</button>}
      </div>
      {open && d && (
        <>
          <VisitorCommentList list={d.comments} onChanged={load} inShare />
          {d.can_manage && (!me?.masked || s.created_by === me.email) && d.comments.length > 0 && (
            <button className="big danger" disabled={busy} onClick={removeAll}>Remove all visitor comments and changes from this link</button>
          )}
        </>
      )}
      {err && <p className="error">{err}</p>}
      {toast && <UndoToast r={toast} onUndo={undo} onClose={close} />}
    </div>
  );
}
