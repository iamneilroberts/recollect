import { useCallback, useEffect, useRef, useState } from "react";
import { api, displayNames, imgUrl, plural, type Crop, type ImgInfo, type Pending, type PersonRow } from "./api";
import { ChangeItem, groupChanges, isoDay, Picks } from "./Details";
import { FaceCrop } from "./Faces";
import { appendText, MicButton } from "./Dictation";
import { press, useKeys } from "./keys";
import { Badges, FamilyWeek, type Badge, type Kudos } from "./Kudos";
import { HomeButton } from "./HomeButton";

// #33 the help feed: one photo and one quick question per card, swipe up for the next. Each answer uses the same
// route as the rest of the app, so what a person enters here is confirmed and locked like anywhere else.

type Photo = ImgInfo & { width: number; height: number };
type Tile = Crop & { face_id: string };
type Card = { key: string; photo: Photo } & (
  | { kind: "face"; mode: "suggested" | "group" | "single"; face: Tile; person?: { id: string; name: string }; group?: { id: string; size: number; faces: Tile[] } }
  | { kind: "change"; changes: (Pending & { photo_id: string; confidence: number | null })[] }
  | { kind: "question"; question: { id: string | null; text: string; from: string | null; to_me: boolean } }
  | { kind: "basics"; field: "date" | "place"; batch: { id: string; title: string; missing: number }; photos: Photo[] }
);
type LogKind = "face" | "change" | "question" | "date" | "place";
type Stats = { today: Record<LogKind | "total", number>; streak: number; family_week: number };
/** Called when a card is answered: what to log, how many it covered, and the line to leave on the card. kind null:
 *  nothing to log (someone else answered it first). */
type Done = (kind: LogKind | null, n: number, msg: string, added?: Added) => void;
/** Someone an answer just added as a new person: the finished card links to their page (family, more photos). */
type Added = { id: string; name: string };
const addedBy = (body: object, id?: string | null): Added | undefined => {
  const p = (body as { person?: { display_name: string } }).person;
  return p && id ? { id, name: p.display_name } : undefined;
};

/** With a mouse there is no swipe: J (or the › button) moves on. */
const NEXT = matchMedia("(pointer:fine)").matches ? "Press J for the next one" : "Swipe up for the next one";
const TITLE: Record<string, string> = { all: "Help out", faces: "Faces to name", changes: "AI changes to check", questions: "Questions", basics: "Missing dates and places" };
const tz = () => new Date().getTimezoneOffset();
const GONE = "Someone just answered this one.";

/** What a person typed on a card, kept while they swipe away and back (cards far from view are unmounted). */
const drafts = new Map<string, unknown>();
function useDraft<T>(key: string, init: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => (drafts.has(key) ? (drafts.get(key) as T) : init));
  return [v, (x: T) => { drafts.set(key, x); setV(x); }];
}
export const forget = (cardKey: string) => { for (const k of [...drafts.keys()]) if (k.startsWith(cardKey + "|")) drafts.delete(k); };

export function Feed({ kind, batch }: { kind: string; batch?: string | null }) {
  const [cards, setCards] = useState<Card[] | null>(null);
  const [done, setDone] = useState<Record<string, string>>({});
  const [added, setAdded] = useState<Record<string, Added>>({});
  const [session, setSession] = useState(0);
  const [stats, setStats] = useState<Stats | null>(null);
  const [cur, setCur] = useState(0);
  const [toast, setToast] = useState(""); // skips and errors only; a saved answer pulses the "N today" pill instead
  const [pulse, setPulse] = useState(0);
  const [people, setPeople] = useState<PersonRow[]>([]);
  const [error, setError] = useState("");
  const [kudos, setKudos] = useState<Kudos | null>(null);
  const [earned, setEarned] = useState<Badge[]>([]);
  const box = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const r = await api<{ cards: Card[] }>("GET", `/api/feed?kind=${encodeURIComponent(kind)}${batch ? `&batch=${encodeURIComponent(batch)}` : ""}`);
      setCards(r.cards);
      setDone({});
      setAdded({});
      setCur(0);
      box.current?.scrollTo({ top: 0 });
      setError("");
    } catch (e) {
      setError(`Could not load the feed (${(e as Error).message})`);
    }
  }, [kind, batch]);
  useEffect(() => { load(); }, [load]);
  // the family's week, and badges I earned this round: shown on the end card, never over a card (#25), and marked seen
  // only once the end card is on screen, so closing mid-round keeps them new for next time
  const loadKudos = useCallback(() => api<Kudos>("GET", `/api/kudos?tz=${tz()}`).then((k) => {
    setKudos(k);
    const fresh = k.badges.filter((b) => b.new);
    if (fresh.length) setEarned((e) => [...e, ...fresh.filter((b) => !e.some((x) => x.id === b.id))]);
  }).catch(() => {}), []);
  const atEnd = !!cards && cur >= cards.length;
  useEffect(() => { if (atEnd && earned.length) api("POST", "/api/kudos/seen", { badges: earned.map((b) => b.id) }).catch(() => {}); }, [atEnd, earned]);
  useEffect(() => {
    loadKudos();
    api<Stats>("GET", `/api/help/stats?tz=${tz()}`).then(setStats).catch(() => {});
    api<PersonRow[]>("GET", "/api/people")
      .then((r) => setPeople([...r].sort((a, b) => b.confirmed_count - a.confirmed_count || a.display_name.localeCompare(b.display_name))))
      .catch(() => {});
  }, [loadKudos]);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(""), 2000); return () => clearTimeout(t); }, [toast]);

  const next = (i: number) => (box.current?.children[i + 1] as HTMLElement | undefined)?.scrollIntoView({ behavior: "smooth" });
  const finish = (i: number, c: Card): Done => (logKind, n, msg, who) => {
    setDone((d) => ({ ...d, [c.key]: msg }));
    forget(c.key);
    if (who) setAdded((a) => ({ ...a, [c.key]: who })); // stays on the card, so the link to their page can be tapped
    else setTimeout(() => next(i), 700);
    if (!logKind) return;
    setSession((s) => s + 1);
    api<Stats>("POST", "/api/help/log", { kind: logKind, n: Math.max(1, Math.min(n, 500)), tz: tz() })
      .then((s) => { setStats(s); setPulse((p) => p + 1); })
      .catch(() => {})
      .then(loadKudos);
  };
  const skip = (i: number, c: Card) => {
    api("POST", "/api/feed/skip", { key: c.key }).catch(() => setToast("Skipped here, but it may come back next time."));
    setDone((d) => ({ ...d, [c.key]: "Skipped for now" }));
    next(i);
  };
  const close = () => { if (history.length > 1) history.back(); else location.hash = "#/"; };
  const go = (i: number) => (box.current?.children[i] as HTMLElement | undefined)?.scrollIntoView({ behavior: "smooth" });
  const here = () => box.current?.children[cur];
  const c = cards?.[cur];
  const pos = cards?.length ? Math.min(cur + 1, cards.length) : 0;
  const arrow = (d: string) => <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
  useKeys({
    j: () => go(cur + 1), ArrowDown: () => go(cur + 1),
    k: () => go(cur - 1), ArrowUp: () => go(cur - 1),
    s: () => { if (c && !done[c.key]) skip(cur, c); },
    y: () => press(here(), "y"),
    n: () => press(here(), "n"),
    "/": () => { const f = here()?.querySelector<HTMLElement>("input, textarea"); if (f) f.focus(); else press(here(), "/"); },
    Escape: close,
  });

  return (
    <div className="feed">
      <div className="feedbar">
        <button className="fclose" onClick={close} aria-label="Close">×<kbd>Esc</kbd></button>
        <HomeButton />
        <div className="ftitle">
          <strong>{TITLE[kind] ?? "Help out"}</strong>
          <span className="sub">
            {pos > 0 && <span className="fpos">{pos} of {cards!.length} in this round · </span>}
            {session ? `${plural(session, "answer")} this visit` : NEXT}
            {stats && stats.streak > 1 ? ` · ${stats.streak} days in a row` : ""}
          </span>
          <span className="sub keyhint">Keys: Y yes · N no · S skip · J/K next/back · / type a name, Enter saves it · Esc close</span>
        </div>
        {pos > 0 && <span className="fprog"><b>{pos} of {cards!.length} in this round</b><span className="ftrack" aria-hidden="true"><span style={{ width: `${(pos / cards!.length) * 100}%` }} /></span></span>}
        {stats && stats.today.total > 0 && <span key={pulse} className={"ftoday" + (pulse ? " bump" : "")}><b>{stats.today.total}</b> today</span>}
      </div>
      {pos > 0 && <span className="ftrack" aria-hidden="true"><span style={{ width: `${(pos / cards!.length) * 100}%` }} /></span>}
      {error && <p className="error">{error}</p>}
      <div className="feedscroll" ref={box} onScroll={(e) => setCur(Math.round(e.currentTarget.scrollTop / Math.max(1, e.currentTarget.clientHeight)))}>
        {cards?.map((c, i) => {
          const near = Math.abs(i - cur) <= 1;
          return (
            <section className="fcard" key={c.key} aria-label={`Card ${i + 1}`}>
              <div className="fwrap">
                {done[c.key] ? (
                  <div className="fdone"><p>{done[c.key]}</p>{added[c.key] && <p><a href={`#/people/${added[c.key].id}`}>Open {added[c.key].name}'s page</a></p>}<p className="sub">{NEXT}</p></div>
                ) : near ? (
                  <CardBody c={c} people={people} onDone={finish(i, c)} />
                ) : (
                  <div className="fstage" />
                )}
                <div className="ffoot">
                  {!done[c.key] && <button className="fskip" data-key="s" onClick={() => skip(i, c)}>Skip for now</button>}
                  <a href={`#/photo/${c.photo.id}`}>Open photo</a>
                </div>
              </div>
            </section>
          );
        })}
        {cards && (
          <section className="fcard fend">
            <div className="fwrap"><div className="fdone">
              <p><strong>{cards.length ? "That's all for now." : "Nothing here needs help right now."}</strong></p>
              {earned.length > 0 && <><p>You earned {earned.length === 1 ? "a badge" : `${earned.length} badges`}!</p><Badges list={earned} /></>}
              {stats && stats.today.total > 0 && <p>Today you helped with {plural(stats.today.total, "photo or face", "photos and faces")}. Thank you.</p>}
              {kudos ? <FamilyWeek w={kudos.week} />
                : stats && stats.family_week > 0 && <p className="sub">The family helped with {plural(stats.family_week, "photo or face", "photos and faces")} this week.</p>}
              <div className="row">
                {cards.length > 0 && <button className="big primary" onClick={() => { setEarned([]); load(); }}>Load more</button>}
                <button className="big" onClick={close}>Done</button>
              </div>
            </div></div>
          </section>
        )}
      </div>
      <button className="farr prev" onClick={() => go(cur - 1)} aria-label="Back to the last card">{arrow("M15 6l-6 6 6 6")}<kbd>K</kbd></button>
      <button className="farr next" onClick={() => go(cur + 1)} aria-label="Next card">{arrow("M9 6l6 6-6 6")}<kbd>J</kbd></button>
      <div className="flegend" aria-hidden="true">
        <span><kbd>Y</kbd> yes</span><span><kbd>N</kbd> no</span><span><kbd>S</kbd> skip</span>
        <span><kbd>J</kbd><kbd>K</kbd> next / back</span><span><kbd>/</kbd> type a name</span><span><kbd>Esc</kbd> close</span>
      </div>
      {toast && <div className="ftoast" role="status">{toast}</div>}
    </div>
  );
}

/** The card's photo, as large as fits, turned upright. */
function Stage({ p }: { p: Photo }) {
  return (
    <div className="fstage">
      <img className={p.rotation % 180 ? "side" : ""} src={imgUrl("web", p)} style={{ transform: `translate(-50%, -50%) rotate(${p.rotation}deg)` }} alt="" />
    </div>
  );
}

function CardBody({ c, people, onDone }: { c: Card; people: PersonRow[]; onDone: Done }) {
  if (c.kind === "face" && c.mode === "group") return <GroupBody c={c} people={people} onDone={onDone} />;
  if (c.kind === "face" && c.mode === "suggested") return <SuggestedBody c={c} people={people} onDone={onDone} />;
  if (c.kind === "basics") return <BasicsBody c={c} onDone={onDone} />;
  return (
    <>
      <Stage p={c.photo} />
      <div className="fpanel">
        {c.kind === "face" && c.mode === "single" && <SingleBody c={c} people={people} onDone={onDone} />}
        {c.kind === "change" && groupChanges(c.changes).map((row) => (
          <ChangeItem key={row.key} c={{ ...row, photo: undefined }} onDone={() => onDone("change", 1, "Thanks. Saved.")} />
        ))}
        {c.kind === "question" && <QuestionBody c={c} onDone={onDone} />}
      </div>
    </>
  );
}

/** Run an answer. When someone else got there first (the routes answer 409 with these words), the card just ends. */
function useAct(onError: (m: string) => void, onDone: Done) {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); } catch (e) {
      const m = (e as Error).message;
      if (/someone just answered|can be named now/.test(m)) onDone(null, 0, GONE);
      else { onError(`That did not work (${m})`); setBusy(false); }
    }
  };
  return { busy, run };
}

/** "Is this Kat?": the face as large as fits, Yes and No at the bottom in thumb reach, or a different name. */
function SuggestedBody({ c, people, onDone }: { c: Extract<Card, { kind: "face" }>; people: PersonRow[]; onDone: Done }) {
  const [err, setErr] = useState("");
  const [other, setOther] = useDraft(`${c.key}|other`, false);
  const { busy, run } = useAct(setErr, onDone);
  const who = c.person!.name;
  const act = (body: object, msg: string) => run(async () => {
    const r = await api<{ face?: { person_id: string | null } }>("POST", `/api/faces/${c.face.face_id}`, { ...body, expect: "suggested" });
    onDone("face", 1, msg, addedBy(body, r.face?.person_id));
  });
  return (
    <>
      <div className="fstage fface"><FaceCrop crop={c.face} className="fill" /></div>
      <div className="fpanel">
        <p className="fq big">Is this {who}?</p>
        <p className="sub">It looks like photos where {who} is already named. Only you can say for sure.</p>
        {other ? (
          <NamePicker draft={c.key} people={people.filter((p) => p.id !== c.person!.id)} all={people} count={1} busy={busy} focus
            onSave={(t, name) => act("person_id" in t ? { action: "confirm", ...t } : { action: "new_person", ...t }, `Named ${name}. Saved.`)} />
        ) : (
          <button className="big pill" data-key="/" disabled={busy} onClick={() => setOther(true)}>Someone else? Type a name</button>
        )}
        {err && <p className="error">{err}</p>}
        <div className="fanswers">
          <button className="big primary" data-key="y" disabled={busy} onClick={() => act({ action: "confirm", person_id: c.person!.id }, `Yes, ${who}. Saved.`)}>Yes, {who}</button>
          <button className="big" data-key="n" disabled={busy} onClick={() => act({ action: "reject" }, `Not ${who}. Saved.`)}>No</button>
        </div>
      </div>
    </>
  );
}

/** Type a name or tap someone already added. `count` is how many faces the name goes to.
 *  Typing narrows the people already added; when only one matches, Enter (or the big button) picks them. Unless the
 *  typed name is exactly someone already added, "Add <name> as a new person" stays one tap away. */
export function NamePicker({ draft, people, all, count, busy, focus, onSave }: { draft: string; people: PersonRow[]; all?: PersonRow[]; count: number; busy: boolean; focus?: boolean; onSave: (target: object, name: string) => void }) {
  const [q, setQ] = useDraft(`${draft}|name`, "");
  const [chosen, setChosen] = useState<PersonRow | null>(null);
  const typed = q.trim();
  // a typed name that two people share picks neither: tap the one you mean (#8); exact names come first so none is cut off
  const same = typed ? people.filter((p) => p.display_name.toLowerCase() === typed.toLowerCase()) : [];
  const matches = typed ? [...same, ...people.filter((p) => !same.includes(p) && (p.display_name + " " + (p.relation_to_me ?? "")).toLowerCase().includes(typed.toLowerCase()))].slice(0, 5) : people.slice(0, 5);
  const exact = same.length === 1 ? same[0] : null;
  const pick = chosen ?? exact ?? (typed && matches.length === 1 ? matches[0] : null);
  const label = displayNames(all ?? people); // labels from everyone, so "Change to someone else" still says which Bea
  const name = (pick && label.get(pick.id)) ?? typed;
  const canAdd = !!typed && !chosen && !same.length;
  return (
    <>
      <input value={q} onChange={(e) => { setQ(e.target.value); setChosen(null); }} placeholder="Type a name" autoFocus={focus}
        onKeyDown={(e) => {
          // Enter saves only to someone already added; a new person still takes a tap, so a typo can't make one
          if (e.key === "Enter" && pick && count && !busy) { e.preventDefault(); onSave({ person_id: pick.id }, name); }
          if (e.key === "Escape") e.currentTarget.blur();
        }} maxLength={100} aria-label="Who is this?" />
      {matches.length > 0 && (
        <div className="chips">
          {matches.map((p) => (
            <button key={p.id} type="button" className={"chip" + (pick?.id === p.id ? " on" : "")} onClick={() => { setChosen(p); setQ(p.display_name); }}>{label.get(p.id)}</button>
          ))}
        </div>
      )}
      {typed && !count && <button className="big primary" disabled>Every face is marked as not this person</button>}
      {typed && count > 0 && !pick && same.length > 1 && <button className="big primary" disabled>Tap the {typed} you mean</button>}
      {typed && count > 0 && pick && (
        <button className="big primary" disabled={busy} onClick={() => onSave({ person_id: pick.id }, pick.display_name)}>
          {count === 1 ? `This is ${name}` : `These ${count} are ${name}`}<kbd>Enter</kbd>
        </button>
      )}
      {count > 0 && canAdd && (
        <button className={"big" + (pick ? "" : " primary")} disabled={busy} onClick={() => onSave({ person: { display_name: typed } }, typed)}>
          + Add “{typed}” as a new person
        </button>
      )}
    </>
  );
}

function SingleBody({ c, people, onDone }: { c: Extract<Card, { kind: "face" }>; people: PersonRow[]; onDone: Done }) {
  const [err, setErr] = useState("");
  const { busy, run } = useAct(setErr, onDone);
  const act = (body: object, msg: string) => run(async () => {
    const r = await api<{ face?: { person_id: string | null } }>("POST", `/api/faces/${c.face.face_id}`, { ...body, expect: "unknown" });
    onDone("face", 1, msg, addedBy(body, r.face?.person_id));
  });
  return (
    <>
      <div className="fhead"><FaceCrop crop={c.face} className="med" /><p className="fq">Who is this?</p></div>
      <NamePicker draft={c.key} people={people} count={1} busy={busy}
        onSave={(t, name) => act("person_id" in t ? { action: "confirm", ...t } : { action: "new_person", ...t }, `Named ${name}. Saved.`)} />
      <button className="big" disabled={busy} onClick={() => act({ action: "ignore" }, "Left unnamed.")}>Not family / ignore</button>
      {err && <p className="error">{err}</p>}
    </>
  );
}

/** Look-alike unknown faces: untick any that don't belong, then one name for the rest. */
function GroupBody({ c, people, onDone }: { c: Extract<Card, { kind: "face" }>; people: PersonRow[]; onDone: Done }) {
  const [out, setOut0] = useDraft<Set<string>>(`${c.key}|out`, new Set());
  const setOut = (f: (s: Set<string>) => Set<string>) => setOut0(f(out));
  const [err, setErr] = useState("");
  const { busy, run } = useAct(setErr, onDone);
  const faces = c.group!.faces;
  const yes = faces.filter((f) => !out.has(f.face_id)).map((f) => f.face_id);
  const toggle = (id: string) => setOut((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const save = (target: object, name: string) => run(async () => {
    const r = await api<{ named: number; person_id: string }>("POST", "/api/face-groups/name", { face_ids: yes, not_ids: [...out], ...target });
    onDone("face", r.named, `Named ${plural(r.named, "face")} as ${name}. Saved.`, addedBy(target, r.person_id));
  });
  return (
    <>
      <div className="fstage fgrid">
        {faces.map((f) => (
          <button key={f.face_id} className={"fpick" + (out.has(f.face_id) ? " out" : "")} onClick={() => toggle(f.face_id)} aria-pressed={out.has(f.face_id)} aria-label="Not this person">
            <FaceCrop crop={f} className="fill" />
          </button>
        ))}
      </div>
      <div className="fpanel">
        <p className="fq">Same person? Who is it?</p>
        <p className="sub">{c.group!.size > faces.length ? `${faces.length} of ${c.group!.size} shown. ` : ""}Tap a face that doesn't belong.</p>
        <NamePicker draft={c.key} people={people} count={yes.length} busy={busy} onSave={save} />
        {err && <p className="error">{err}</p>}
      </div>
    </>
  );
}

function QuestionBody({ c, onDone }: { c: Extract<Card, { kind: "question" }>; onDone: Done }) {
  const [text, setText] = useDraft(`${c.key}|text`, "");
  const [err, setErr] = useState("");
  const { busy, run } = useAct(setErr, onDone);
  const q = c.question;
  const save = () => run(async () => {
    const r = await api<{ first: boolean }>("POST", `/api/photos/${c.photo.id}/answer`, { ...(q.id ? { question_id: q.id } : { question: q.text }), answer: text });
    onDone("question", 1, r.first ? "Thanks. Your answer was added to the photo's note." : "Someone answered just before you. Both answers were added to the photo's note.");
  });
  return (
    <>
      <p className="fq">{q.text}</p>
      <p className="sub">{q.from ? (q.to_me ? `${q.from} asked you` : `${q.from} asked the family`) : "A question the AI had about this photo"}</p>
      <textarea rows={2} maxLength={500} value={text} onChange={(e) => setText(e.target.value)} placeholder="What you know, or your best guess" aria-label="Your answer" />
      <MicButton onText={(t) => setText(appendText(text, t))} />
      <button className="big primary" disabled={busy || !text.trim()} onClick={save}>{busy ? "Saving…" : "Save answer"}</button>
      {err && <p className="error">{err}</p>}
    </>
  );
}

const DECADES = [1940, 1950, 1960, 1970, 1980, 1990, 2000, 2010];

/** #28: neighbouring photos from one batch that all lack a date (or a place): one answer for all the ticked ones. */
function BasicsBody({ c, onDone }: { c: Extract<Card, { kind: "basics" }>; onDone: Done }) {
  const [out, setOut0] = useDraft<Set<string>>(`${c.key}|out`, new Set());
  const setOut = (f: (s: Set<string>) => Set<string>) => setOut0(f(out));
  const [from, setFrom] = useDraft(`${c.key}|from`, "");
  const [to, setTo] = useDraft(`${c.key}|to`, "");
  const [pl, setPl] = useDraft(`${c.key}|place`, { name: "", city: "", state: "" });
  const [err, setErr] = useState("");
  const { busy, run } = useAct(setErr, onDone);
  const ids = c.photos.filter((p) => !out.has(p.id)).map((p) => p.id);
  const toggle = (id: string) => setOut((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const send = (v: object) => run(async () => {
    const r = await api<{ applied: { date: number; place: number } }>("POST", "/api/photos/bulk", { photo_ids: ids, ...v });
    const n = c.field === "date" ? r.applied.date : r.applied.place;
    onDone(c.field, n, `Added to ${plural(n, "photo")}. Saved.`);
  });
  function saveDate() {
    const lo = isoDay(from || to, false), hi = isoDay(to.trim() || from, true);
    if (!lo || !hi) return setErr("Type a year like 1994, or a date like 1994-06-12.");
    if (lo > hi) return setErr("The first date must come before the second.");
    send({ date_earliest: lo, date_latest: hi });
  }
  const what = c.field === "date" ? "date" : "place";
  return (
    <>
      <div className="fstage fgrid">
        {c.photos.map((p) => (
          <button key={p.id} className={"fpick" + (out.has(p.id) ? " out" : "")} onClick={() => toggle(p.id)} aria-pressed={out.has(p.id)} aria-label="Leave this one out">
            <img src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" />
          </button>
        ))}
      </div>
      <div className="fpanel">
        <p className="fq">{c.field === "date" ? "When were these taken?" : "Where were these taken?"}</p>
        <p className="sub">{plural(c.photos.length, "photo")} from {c.batch.title} with no {what}. Tap any that don't fit.</p>
        {c.field === "date" ? (
          <>
            <div className="chips">
              {DECADES.map((d) => (
                <button key={d} type="button" className={"chip" + (from === String(d) && to === String(d + 9) ? " on" : "")} onClick={() => { setFrom(String(d)); setTo(String(d + 9)); setErr(""); }}>{d}s</button>
              ))}
            </div>
            <div className="row">
              <label>From<input value={from} onChange={(e) => setFrom(e.target.value)} placeholder="1994" inputMode="numeric" /></label>
              <label>To<input value={to} onChange={(e) => setTo(e.target.value)} placeholder="same" inputMode="numeric" /></label>
            </div>
            <button className="big primary" disabled={busy || !ids.length || !(from.trim() || to.trim())} onClick={saveDate}>Add to {plural(ids.length, "photo")}</button>
          </>
        ) : (
          <>
            <input value={pl.name} onChange={(e) => setPl({ ...pl, name: e.target.value })} placeholder="Grandma's house" maxLength={200} aria-label="Place" />
            <Picks kind="place" q={pl.name} busy={busy} onPick={(id) => send({ place_id: id })} />
            <div className="row">
              <label>Town or city<input value={pl.city} onChange={(e) => setPl({ ...pl, city: e.target.value })} maxLength={200} /></label>
              <label>State<input value={pl.state} onChange={(e) => setPl({ ...pl, state: e.target.value })} maxLength={200} /></label>
            </div>
            <button className="big primary" disabled={busy || !ids.length || !(pl.name.trim() || pl.city.trim())}
              onClick={() => send({ place: { name: pl.name.trim() || null, city: pl.city.trim() || null, state: pl.state.trim() || null, country: null } })}>
              Add to {plural(ids.length, "photo")}
            </button>
          </>
        )}
        {err && <p className="error">{err}</p>}
      </div>
    </>
  );
}
