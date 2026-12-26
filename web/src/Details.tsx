import { useEffect, useState } from "react";
import { api, imgUrl, placeName, placeWhere, plural, recheck, setPhotoList, useMe, type Enrich, type Event, type ImgInfo, type Item, type ListMeta, type Origin, type Pending, type Place, type Shown } from "./api";
import { Blur } from "./Sensitive";
import { appendText, MicButton } from "./Dictation";
import { VisitorTag } from "./VisitorComments";

const CATEGORIES = ["candid people", "posed group", "portrait", "baby or child", "event", "scenery", "building", "vehicle", "pet or animal", "document or other"];
const OCCASIONS = ["Christmas", "Easter", "Thanksgiving", "birthday", "wedding", "graduation", "vacation", "reunion", "funeral", "holiday other", "none"];
const SETTINGS = ["indoor", "outdoor"];
/** Plain words for the category values the AI uses; the stored value does not change. */
const CAT_WORDS: Record<string, string> = { "candid people": "people, not posed", event: "party or gathering", "document or other": "document or something else" };

type Kind = "select" | "date" | "place" | "event" | "tags" | "line" | "text" | "read";
type Row = { key: string; label: string; kind: Kind; options?: string[]; always?: boolean; hint?: string };
const ROWS: Row[] = [
  { key: "category", label: "Category", kind: "select", options: CATEGORIES, always: true, hint: "What kind of photo: portrait, group, scenery…" },
  { key: "date", label: "Date", kind: "date", always: true },
  { key: "place", label: "Place", kind: "place", always: true },
  { key: "event", label: "Event", kind: "event", always: true, hint: "e.g. Jordan's 2nd birthday" },
  { key: "occasion", label: "Occasion", kind: "select", options: OCCASIONS, always: true, hint: "The kind of day: birthday, Christmas…" },
  { key: "setting", label: "Setting", kind: "select", options: SETTINGS, always: true },
  { key: "description", label: "Description", kind: "text", always: true },
  { key: "tags", label: "Tags", kind: "tags", always: true },
  { key: "visible_text", label: "Text on the print", kind: "text" },
  { key: "back_text", label: "Text on the back", kind: "text" },
  { key: "open_questions", label: "Questions", kind: "read" },
];
const LABEL: Record<string, string> = Object.fromEntries(ROWS.map((r) => [r.key, r.label]));
LABEL.caption = "Caption";
LABEL.people = "People named"; // read from a note or a visitor's comment: names, not faces
export const fieldLabel = (f: string) => LABEL[f] ?? f;

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "1994", "Jun 1994", "1990–1999", "from 1990". */
export function dateText(lo: unknown, hi: unknown): string {
  const a = typeof lo === "string" ? lo : null, b = typeof hi === "string" ? hi : null;
  if (!a && !b) return "";
  if (!a) return `until ${b!.slice(0, 4)}`;
  if (!b) return `from ${a.slice(0, 4)}`;
  if (a === b) return `${MON[Number(a.slice(5, 7)) - 1] ?? ""} ${Number(a.slice(8, 10))}, ${a.slice(0, 4)}`;
  if (a.slice(0, 7) === b.slice(0, 7)) return `${MON[Number(a.slice(5, 7)) - 1] ?? ""} ${a.slice(0, 4)}`;
  return a.slice(0, 4) === b.slice(0, 4) ? a.slice(0, 4) : `${a.slice(0, 4)}–${b.slice(0, 4)}`;
}

/** A field value as one line of text. Dates arrive as [earliest, latest]. */
export function fmt(field: string, v: unknown): string {
  if (v == null || v === "") return "";
  if (field === "date") return dateText((v as unknown[])[0], (v as unknown[])[1]);
  if (field === "place" && typeof v === "object") {
    const p = v as Record<string, string | null>;
    return [p.name, p.address, p.city, p.state, p.country && p.country !== "US" && p.country !== "USA" ? p.country : null].filter(Boolean).join(", ");
  }
  if (field === "people" && Array.isArray(v))
    return v.map((p: { name?: string; relation?: string | null }) => (p.relation ? `${p.name} (${p.relation})` : String(p.name ?? ""))).join(", ");
  if (Array.isArray(v)) return v.join(field === "open_questions" ? " · " : ", ");
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (field === "category") return CAT_WORDS[String(v)] ?? String(v);
  return String(v);
}

/** Where a value came from. A note's facts are `user` but not locked. */
function src(s: { source: string; locked?: boolean }) {
  if (s.source === "user") return s.locked === false ? "note" : "you";
  if (s.source === "batch_context") return "batch";
  if (s.source === "rule") return "camera"; // a digital photo's EXIF date (#6)
  return "AI";
}
const isAI = (s: { source: string }) => src(s) === "AI";
/** #5, the brand's pair: a person's confirmed value is ink, "✓ Kat"; the AI's is pencil, "AI guess"; a note's is plain text. */
export const Src = ({ s }: { s: { source: string; locked?: boolean; origin?: Origin | null; by?: string | null } }) =>
  s.origin ? <VisitorTag o={s.origin} short ok={s.locked} />
    : s.locked ? <span className="src you">✓ {s.by ?? "Confirmed"}</span>
    : src(s) === "note" ? <span className="sub">from a note</span>
    : <span className={"src " + src(s).toLowerCase()}>{src(s) === "AI" ? "AI guess" : src(s)}</span>;

/** Evidence may arrive as a JSON string from the database. */
function ev(e: unknown): string[] {
  if (Array.isArray(e)) return e.map(String);
  if (typeof e === "string") {
    try { const j = JSON.parse(e); return Array.isArray(j) ? j.map(String) : [e]; } catch { return [e]; }
  }
  return [];
}

/** One change to confirm. The two date fields of one photo are merged so a range is accepted or kept as a whole. */
export type ChangeRow = { key: string; ids: string[]; field: string; value: unknown; current: unknown; evidence: string[]; photo_id?: string; photo?: ImgInfo; origin?: Origin | null };
export function groupChanges(list: (Pending & { photo_id?: string; photo?: ImgInfo })[]): ChangeRow[] {
  const out: ChangeRow[] = [];
  const dates = new Map<string, ChangeRow>();
  for (const c of list) {
    const i = c.field === "date_earliest" ? 0 : c.field === "date_latest" ? 1 : -1;
    if (i < 0) {
      out.push({ key: c.assertion_id, ids: [c.assertion_id], field: c.field, value: c.value, current: c.current?.value ?? null, evidence: ev(c.evidence), photo_id: c.photo_id, photo: c.photo, origin: c.origin });
      continue;
    }
    const k = `${c.photo_id ?? ""}|${c.origin?.comment_id ?? ""}`; // a visitor's dates are their own row
    let row = dates.get(k);
    if (!row) {
      row = { key: c.assertion_id, ids: [], field: "date", value: [null, null], current: [null, null], evidence: [], photo_id: c.photo_id, photo: c.photo, origin: c.origin };
      dates.set(k, row);
      out.push(row);
    }
    row.ids.push(c.assertion_id);
    (row.value as unknown[])[i] = c.value;
    (row.current as unknown[])[i] = c.current?.value ?? null;
    for (const e of ev(c.evidence)) if (!row.evidence.includes(e)) row.evidence.push(e);
  }
  return out;
}

/** "Keep 1996", "Keep Thornton": the first part of the current value, cut short. */
export function keepLabel(c: ChangeRow) {
  const cur = fmt(c.field, c.current);
  const first = c.field === "place" ? cur.split(", ")[0] : cur;
  return cur ? `Keep ${first.length > 16 ? first.slice(0, 15).trimEnd() + "…" : first}` : "Leave empty";
}

/** Old → new with the AI's reasons, and Accept / Keep. */
export function ChangeItem({ c, onDone }: { c: ChangeRow; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  async function act(action: "accept" | "keep") {
    setBusy(true);
    try {
      await api("POST", "/api/changes", { assertion_ids: c.ids, action });
      onDone();
    } catch (e) {
      setErr(`That did not work (${(e as Error).message})`);
      setBusy(false);
    }
  }
  const cur = fmt(c.field, c.current);
  const keep = keepLabel(c);
  return (
    <div className={"change" + (c.origin ? " visitor" : "")}>
      {c.photo && (
        <a href={`#/photo/${c.photo.id}`} className="cthumb" aria-label="Open photo">
          <Blur on={c.photo.sensitive}><img src={imgUrl("thumb", c.photo)} style={{ transform: `rotate(${c.photo.rotation}deg)` }} alt="" loading="lazy" /></Blur>
        </a>
      )}
      <div className="cbody">
        {c.origin && <VisitorTag o={c.origin} />}
        <strong>{LABEL[c.field] ?? c.field}</strong>
        <p className="cdiff">
          {cur ? <s>{cur}</s> : <span className="sub">(empty)</span>} → <strong>{fmt(c.field, c.value)}</strong>
        </p>
        {c.evidence.length > 0 && <ul className="evidence">{c.evidence.map((e, i) => <li key={i}>{e}</li>)}</ul>}
        <div className="row">
          <button className="big primary" data-key="y" disabled={busy} onClick={() => act("accept")}>Accept</button>
          <button className="big keep" data-key="n" disabled={busy} onClick={() => act("keep")} title={cur ? `Keep ${cur}` : undefined}>{keep}</button>
        </div>
        {err && <p className="error">{err}</p>}
      </div>
    </div>
  );
}

function statusText(e: Enrich | undefined) {
  const s = e?.status ?? null;
  if (s === "queued" || s === "running") return "Checking…";
  if (s === "failed") return "Couldn't check";
  if (s === "done") {
    const d = e?.enriched_at ? new Date(e.enriched_at) : null;
    const when = d ? `${MON[d.getMonth()]} ${d.getDate()}${d.getFullYear() !== new Date().getFullYear() ? `, ${d.getFullYear()}` : ""}` : "";
    return `Checked ${when}`.trim() + (e?.stale ? " · New info since then" : "");
  }
  return "Not checked yet";
}

/** A caption without a trailing mention of the date the tile already shows ("…, about 1996" → "…"). */
function captionText(caption: string | null | undefined, date: string | null | undefined): string {
  const c = caption ?? "";
  if (!date) return c;
  const esc = date.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const cut = c.replace(new RegExp(`[,;]?\\s*(?:(?:in|about|around|circa)\\s+)?\\(?${esc}\\)?\\.?$`, "i"), "").trim();
  return cut || c;
}

/** A grid of photos that open in the photo view; swiping there goes through this grid. */
export function PhotoGrid({ photos, badge }: { photos: Item[]; badge?: (p: Item) => React.ReactNode }) {
  return (
    <div className="grid strip">
      {photos.map((p) => (
        <a key={p.id} className="cell cap" href={`#/photo/${p.id}`} aria-label="Open photo" onClick={() => setPhotoList(photos.map((x) => x.id))}>
          <TileBody p={p}>{badge?.(p)}</TileBody>
        </a>
      ))}
    </div>
  );
}

/** Grid tile body: thumbnail (with any badges as children), then date and caption (up to 2 lines), only those it has (#9). */
export function TileBody({ p, children }: { p: ImgInfo & ListMeta; children?: React.ReactNode }) {
  const cap = captionText(p.caption, p.date_label);
  return (
    <>
      <span className="th">
        <Blur on={p.sensitive}><img src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" loading="lazy" /></Blur>
        {children}
      </span>
      {(p.date_label || cap) && (
        <span className="meta">
          {p.date_label && <span className="dl">{p.date_label}</span>}
          {cap && <span className="cp">{cap}</span>}
        </span>
      )}
    </>
  );
}

/** The Details card on the photo view: every enriched field with its source, editable, plus changes waiting for a yes. */
export function DetailsCard({ id, shown, pending, enrich, note, noteDirty, onChanged }: {
  id: string; shown: Record<string, Shown>; pending: Pending[]; enrich?: Enrich; note?: string | null; noteDirty?: boolean; onChanged: () => void | Promise<void>;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const checking = enrich?.status === "queued" || enrich?.status === "running";
  const admin = useMe()?.role === "admin"; // the AI's check is an admin detail (#12)

  // the date row combines the two date fields
  const dateShown = shown.date_earliest ?? shown.date_latest;
  const view = (key: string): Shown | undefined =>
    key === "date" ? (dateShown && { ...dateShown, value: [shown.date_earliest?.value ?? null, shown.date_latest?.value ?? null] }) : shown[key];

  async function run(f: () => Promise<unknown>) {
    setBusy(true);
    setErr("");
    try {
      await f();
      setEditing(null);
      await onChanged();
    } catch (e) {
      setErr(`Could not save (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }
  const patch = (field: string, body: object) => api("PATCH", `/api/photos/${id}/fields`, { field, ...body });
  const accept = (key: string) =>
    run(async () => {
      const fields = key === "date" ? ["date_earliest", "date_latest"] : [key];
      for (const f of fields) if (shown[f] && !shown[f].locked) await patch(f, { accept: shown[f].assertion_id });
    });
  const save = (key: string, value: unknown) =>
    run(async () => {
      if (key !== "date") return patch(key, { value });
      const [lo, hi] = value as [string, string];
      // keep earliest ≤ latest after each call: move the far end first
      const oldHi = shown.date_latest?.value as string | undefined;
      if (oldHi && lo > oldHi) { await patch("date_latest", { value: hi }); await patch("date_earliest", { value: lo }); }
      else { await patch("date_earliest", { value: lo }); await patch("date_latest", { value: hi }); }
    });

  // empty fields fold into one "Add place · event · …" row; the one being edited opens in place
  const isEmpty = (r: Row) => r.kind !== "read" && !fmt(r.key, view(r.key)?.value) && editing !== r.key;
  const rows = ROWS.filter((r) => (r.always || fmt(r.key, view(r.key)?.value)) && !isEmpty(r));
  const empty = ROWS.filter((r) => r.always && isEmpty(r));
  const changes = groupChanges(pending.map((p) => ({ ...p, photo_id: id })));

  return (
    <section className="card details">
      <div className="dhead">
        <h3>Details</h3>
        {admin && <>
          <span className="sub">{statusText(enrich)}</span>
          <button className="big" disabled={checking || busy} onClick={async () => { setMsg(await recheck({ photo_ids: [id] })); await onChanged(); }}>
            Re-check
          </button>
        </>}
      </div>
      {msg && <p className="sub">{msg}</p>}
      {err && <p className="error">{err}</p>}
      {changes.length > 0 && (
        <div className="pending">
          <h4>{changes.length === 1 ? "A change to check" : `${changes.length} changes to check`}</h4>
          {changes.map((c) => <ChangeItem key={c.key} c={c} onDone={onChanged} />)}
        </div>
      )}
      {rows.map((r) => {
        const s = view(r.key);
        const text = fmt(r.key, s?.value);
        if (r.key === "open_questions")
          return <Questions key={r.key} id={id} s={s} note={note ?? ""} noteDirty={!!noteDirty} onSaved={onChanged} />;
        if (editing === r.key)
          return (
            <Editor key={r.key} row={r} value={s?.value} refId={s?.ref_id} busy={busy} onSave={(v) => save(r.key, v)}
              onPick={(rid) => run(() => patch(r.key, { [`${r.key}_id`]: rid }))} onCancel={() => { setEditing(null); setErr(""); }} />
          );
        return (
          <div className="drow" key={r.key}>
            <button className="dval" disabled={r.kind === "read"} onClick={() => setEditing(r.key)}>
              <span className="dlabel">{r.label}</span>
              <span className={text ? "" : "quiet"}>{text || (r.hint ? `Add · ${r.hint}` : "Add")}</span>
            </button>
            {s?.ref_id && (r.key === "place" || r.key === "event") && (
              <a className="openrec" href={`#/${r.key}s/${s.ref_id}`} aria-label={`Open this ${r.key}`}>Open</a>
            )}
            {s && text && <Src s={s} />}
            {s && text && isAI(s) && !s.locked && r.kind !== "read" && (
              <button className="okbtn" disabled={busy} onClick={() => accept(r.key)} aria-label={`${r.label}: looks right`}>Looks right</button>
            )}
          </div>
        );
      })}
      {empty.length > 0 && (
        <div className="drow addrow">
          <span className="dlabel">Add</span>
          {empty.map((r, i) => (
            <span key={r.key}>
              {i > 0 && " · "}
              <button className="linkbtn" onClick={() => setEditing(r.key)}>{r.label.toLowerCase()}</button>
            </span>
          ))}
        </div>
      )}
    </section>
  );
}

/** "1994" or "1994-06" or "1994-06-12" → the first or last real day it covers; null if not a date. */
export function isoDay(s: string, end: boolean): string | null {
  const t = s.trim();
  let m: RegExpMatchArray | null;
  if ((m = t.match(/^(\d{4})$/))) return end ? `${m[1]}-12-31` : `${m[1]}-01-01`;
  if ((m = t.match(/^(\d{4})-(\d{1,2})$/))) {
    const mo = Number(m[2]);
    if (mo < 1 || mo > 12) return null;
    const last = new Date(Date.UTC(Number(m[1]), mo, 0)).getUTCDate();
    return `${m[1]}-${String(mo).padStart(2, "0")}-${end ? last : "01"}`;
  }
  if ((m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) {
    const iso = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
    const d = new Date(iso + "T00:00:00Z");
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : null;
  }
  return null;
}
/** Show a stored day as the shortest thing a person would type: a whole year as "1994". */
export const typed = (v: unknown, end: boolean) => {
  const s = typeof v === "string" ? v : "";
  return s.endsWith(end ? "-12-31" : "-01-01") ? s.slice(0, 4) : s;
};

/** Existing places or events whose name, other names or town contain `q`. Tapping one links the photo to it. */
export function Picks({ kind, q, current, busy, onPick }: { kind: "place" | "event"; q: string; current?: string | null; busy: boolean; onPick: (id: string, label: string) => void }) {
  const [all, setAll] = useState<(Place | Event)[] | null>(null);
  useEffect(() => {
    api<{ places?: Place[]; events?: Event[] }>("GET", `/api/${kind}s`)
      .then((r) => setAll((kind === "place" ? r.places : r.events) ?? []))
      .catch(() => setAll([]));
  }, [kind]);
  if (!all?.length) return null;
  const t = q.trim().toLowerCase();
  const list = all.filter((r) => !t || [r.name, ...r.aliases, "city" in r ? r.city : null].some((x) => x?.toLowerCase().includes(t)));
  const label = (r: Place | Event) => ("city" in r ? placeName(r) : r.name);
  const where = (r: Place | Event) => ("city" in r ? placeWhere(r) : [dateText(r.date_earliest, r.date_latest), r.place && placeName(r.place)].filter(Boolean).join(" · "));
  return (
    <div className="picks">
      <p className="sub">{!t ? `Pick a ${kind} you already have, or type a new one.` : list.length ? "Is it one of these?" : `No ${kind} called that yet. Save adds it.`}</p>
      {list.length > 0 && (
        <ul className="plist">
          {list.slice(0, 6).map((r) => (
            <li key={r.id}>
              <button type="button" disabled={busy} onClick={() => onPick(r.id, label(r))} aria-current={r.id === current || undefined}>
                <span>
                  <strong>{label(r)}</strong>
                  <span className="sub">{[where(r), plural(r.photo_count, "photo"), r.id === current ? "this photo's now" : ""].filter(Boolean).join(" · ")}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {list.length > 6 && <p className="sub">{list.length - 6} more. Type to narrow the list.</p>}
    </div>
  );
}

function Editor({ row, value, refId, busy, onSave, onPick, onCancel }: {
  row: Row; value: unknown; refId?: string | null; busy: boolean; onSave: (v: unknown) => void; onPick: (id: string) => void; onCancel: () => void;
}) {
  const place = (value ?? {}) as Record<string, string | null>;
  const dates = (value ?? [null, null]) as unknown[];
  const [t, setT] = useState(() =>
    row.kind === "tags" ? ((value as string[] | undefined) ?? []).join(", ") : row.kind === "date" || row.kind === "place" ? "" : typeof value === "string" ? value : "",
  );
  const [from, setFrom] = useState(typed(dates[0], false));
  const [to, setTo] = useState(typed(dates[1], true));
  const [pl, setPl] = useState({ name: place.name ?? "", city: place.city ?? "", state: place.state ?? "" });
  const [bad, setBad] = useState("");

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (row.kind === "date") {
      const lo = isoDay(from, false), hi = isoDay(to.trim() || from, true);
      if (!lo || !hi) return setBad("Type a year like 1994, or a date like 1994-06-12.");
      if (lo > hi) return setBad("The first date must come before the second.");
      return onSave([lo, hi]);
    }
    if (row.kind === "place") {
      const v = { name: pl.name.trim() || null, city: pl.city.trim() || null, state: pl.state.trim() || null, country: place.country ?? null };
      if (!v.name && !v.city && !v.state) return setBad("Fill in at least one box.");
      return onSave(v);
    }
    if (row.kind === "tags") {
      const tags = t.split(",").map((x) => x.trim()).filter(Boolean);
      return tags.length ? onSave(tags.slice(0, 20)) : setBad("Type at least one tag.");
    }
    return t.trim() ? onSave(t.trim()) : setBad("Type something first.");
  }

  return (
    <form className="dedit" onSubmit={submit}>
      <strong>{row.label}</strong>
      {row.hint && row.kind === "select" && <p className="sub">{row.hint}</p>}
      {row.kind === "select" && (
        <select value={t} onChange={(e) => setT(e.target.value)} aria-label={row.label} autoFocus>
          <option value="">Choose…</option>
          {row.options!.map((o) => <option key={o} value={o}>{row.key === "category" ? CAT_WORDS[o] ?? o : o}</option>)}
        </select>
      )}
      {row.kind === "date" && (
        <div className="row">
          <label>From<input value={from} onChange={(e) => setFrom(e.target.value)} placeholder="1994" inputMode="numeric" autoFocus /></label>
          <label>To<input value={to} onChange={(e) => setTo(e.target.value)} placeholder="same" inputMode="numeric" /></label>
        </div>
      )}
      {row.kind === "place" && (
        <>
          <label>Place<input value={pl.name} onChange={(e) => setPl({ ...pl, name: e.target.value })} placeholder="Grandma's house" maxLength={200} autoFocus /></label>
          <Picks kind="place" q={pl.name || pl.city} current={refId} busy={busy} onPick={onPick} />
          <div className="row">
            <label>Town or city<input value={pl.city} onChange={(e) => setPl({ ...pl, city: e.target.value })} maxLength={200} /></label>
            <label>State<input value={pl.state} onChange={(e) => setPl({ ...pl, state: e.target.value })} maxLength={200} /></label>
          </div>
        </>
      )}
      {row.kind === "event" && (
        <>
          <input value={t} onChange={(e) => setT(e.target.value)} maxLength={200} aria-label={row.label} placeholder={row.hint} autoFocus />
          <Picks kind="event" q={t} current={refId} busy={busy} onPick={onPick} />
        </>
      )}
      {row.kind === "line" && <input value={t} onChange={(e) => setT(e.target.value)} maxLength={200} aria-label={row.label} placeholder={row.hint} autoFocus />}
      {row.kind === "tags" && <input value={t} onChange={(e) => setT(e.target.value)} placeholder="beach, cousins, red car" aria-label={row.label} autoFocus />}
      {row.kind === "text" && (
        <textarea rows={3} value={t} onChange={(e) => setT(e.target.value)} maxLength={row.key === "description" ? 1200 : 2000} aria-label={row.label} autoFocus />
      )}
      {row.kind === "tags" && <p className="sub">Separate tags with commas.</p>}
      {row.kind === "date" && <p className="sub">A year, a month (1994-06) or a day (1994-06-12). Leave “To” empty for the same.</p>}
      {bad && <p className="error">{bad}</p>}
      <div className="row">
        <button className="big primary" disabled={busy || (row.kind === "select" && !t)}>{busy ? "Saving…" : "Save"}</button>
        <button type="button" className="big" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** The AI's questions about a photo, each answerable in place. An answer is added to the photo's note as
 *  "Q: … A: …" (the note reader turns it into facts a person confirmed); answered questions are hidden. */
function Questions({ id, s, note, noteDirty, onSaved }: { id: string; s?: Shown; note: string; noteDirty: boolean; onSaved: () => void | Promise<void> }) {
  const qs = (Array.isArray(s?.value) ? (s!.value as unknown[]) : []).map(String).filter((q) => q && !note.includes(`Q: ${q}`));
  const [open, setOpen] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  if (!qs.length) return null;
  async function save(q: string) {
    const line = `Q: ${q} A: ${text.trim()}`;
    const next = note ? `${note}\n${line}` : line;
    if (next.length > 2000) { setErr("The photo's note is full. Shorten it below, then answer."); return; }
    setBusy(true);
    try {
      await api("PATCH", `/api/photos/${id}`, { note: next });
      setOpen(null); setText(""); setErr("");
      await onSaved();
    } catch (e) {
      setErr(`Could not save the answer (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="drow questions">
      <div className="dval">
        <span className="dlabel">Questions</span>
        {qs.map((q) => (
          <div className="question" key={q}>
            <p>{q}</p>
            {open === q ? (
              <>
                <textarea rows={2} maxLength={500} autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="Your answer" />
                <MicButton onText={(t) => setText((c) => appendText(c, t))} />
                <div className="row">
                  <button className="big primary" disabled={busy || !text.trim() || noteDirty} onClick={() => save(q)}>{busy ? "Saving…" : "Save answer"}</button>
                  <button className="big" disabled={busy} onClick={() => { setOpen(null); setText(""); setErr(""); }}>Cancel</button>
                </div>
              </>
            ) : (
              <button className="big" disabled={noteDirty} onClick={() => { setOpen(q); setText(""); setErr(""); }}>Answer</button>
            )}
          </div>
        ))}
        {noteDirty && <p className="sub">Save the note below first, then answer.</p>}
        {err && <p className="error">{err}</p>}
      </div>
      {s && <Src s={s} />}
    </div>
  );
}
