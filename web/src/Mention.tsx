import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, displayNames } from "./api";

// @mentions in comments. The text box shows plain "@Kat"; encodeMentions turns each "@<member name>" into a token,
// @[Kat](u:12) (the member's users.id), when the comment is posted (the Worker keeps only real users, mentions.ts).
// MentionText shows a token as the member's name as it is now, linked to their person page when the account is linked.

export type Member = { id: number; name: string; person_id: string | null; birth_year: number | null; relation_to_me: string | null; me: boolean };
type Members = { list: Member[]; label: Map<string, string> };

let membersP: Promise<Members> | null = null;
/** Everyone who uses the app, with the same-name rule (#8) applied to their names: asked once per page load. */
export function useMembers(): Members {
  const [m, setM] = useState<Members>({ list: [], label: new Map() });
  useEffect(() => {
    let live = true;
    (membersP ??= api<{ members: Member[] }>("GET", "/api/members").then((r) => ({
      list: r.members,
      label: displayNames(r.members.map((x) => ({ id: String(x.id), display_name: x.name, birth_year: x.birth_year, relation_to_me: x.relation_to_me }))),
    }), (e) => { membersP = null; throw e; })).then((x) => live && setM(x)).catch(() => {});
    return () => { live = false; };
  }, []);
  return m;
}

const TOKEN = /@\[([^\]\n]{1,100})\]\(u:(\d{1,12})\)/g;
const WORD = /[\p{L}\p{N}]/u;

/** "@Kat said hi" -> "@[Kat](u:12) said hi" for each member name (longest first) after an @. A name two
 *  members share even after the same-name rule is left as typed: it can't say who is meant. */
export function encodeMentions(text: string, m: Members): string {
  const names = new Map<string, number | null>();
  for (const x of m.list) {
    const l = m.label.get(String(x.id)) ?? x.name;
    names.set(l.toLowerCase(), names.has(l.toLowerCase()) ? null : x.id);
  }
  const byLength = [...names].filter(([, e]) => e).sort((a, b) => b[0].length - a[0].length);
  let out = "", i = 0;
  while (i < text.length) {
    const at = text[i] === "@" && (i === 0 || !WORD.test(text[i - 1]));
    const hit = at && byLength.find(([l]) => text.slice(i + 1, i + 1 + l.length).toLowerCase() === l && !WORD.test(text[i + 1 + l.length] ?? ""));
    if (hit) {
      const l = text.slice(i + 1, i + 1 + hit[0].length);
      out += `@[${l}](u:${hit[1]})`;
      i += 1 + l.length;
    } else out += text[i++];
  }
  return out;
}

/** A comment's text with each mention as the member's bold name (a link to their page when `link` and they have one). */
export function MentionText({ text, link = true }: { text: string; link?: boolean }) {
  const m = useMembers();
  const parts: React.ReactNode[] = [];
  let last = 0;
  for (const t of text.matchAll(TOKEN)) {
    parts.push(text.slice(last, t.index));
    const who = m.list.find((x) => x.id === Number(t[2]));
    const name = (who && m.label.get(String(who.id))) ?? t[1];
    parts.push(link && who?.person_id
      ? <a key={t.index} className="mention" href={`#/people/${who.person_id}`}>{name}</a>
      : <strong key={t.index} className="mention">{name}</strong>);
    last = t.index! + t[0].length;
  }
  parts.push(text.slice(last));
  return <>{parts}</>;
}

/** The "@query" being typed just before the caret: letters, at most two words. */
function typing(v: string, caret: number) {
  const r = /(^|[^\p{L}\p{N}@])@(\p{L}[\p{L}\p{M}'’.-]*(?: \p{L}[\p{L}\p{M}'’.-]*)?)$/u.exec(v.slice(0, caret));
  return r ? { start: caret - r[2].length - 1, q: r[2].toLowerCase() } : null;
}

type Props = Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange"> & {
  value: string; onChange: (v: string) => void; mentions?: boolean;
};

/** A textarea that suggests members while you type "@Ka…": tap a name or press Enter (or Tab) to put it in; up and down
 *  move, Escape closes. The list sits just above the box, so on a phone it stays above the keyboard, and pressing a
 *  row never takes the focus from the box. `mentions={false}` makes it a plain textarea. */
export function MentionInput({ value, onChange, mentions = true, onKeyDown, ...rest }: Props) {
  const m = useMembers();
  const ref = useRef<HTMLTextAreaElement>(null);
  const place = useRef<number | null>(null); // where the caret goes once an inserted name is in the box
  useLayoutEffect(() => {
    if (place.current === null || !ref.current) return;
    ref.current.focus();
    ref.current.setSelectionRange(place.current, place.current);
    place.current = null;
  });
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [closed, setClosed] = useState<string | null>(null); // Escape: closed for this query
  const at = mentions ? typing(value, caret) : null;
  const options = useMemo(() => {
    if (!at) return [];
    return m.list.filter((x) => !x.me).map((x) => ({ ...x, label: m.label.get(String(x.id)) ?? x.name }))
      .filter((x) => { const l = x.label.toLowerCase(); return l.startsWith(at.q) || (!at.q.includes(" ") && l.split(/\s+/).some((w) => w.startsWith(at.q))); })
      .slice(0, 6);
  }, [at?.q, m]); // eslint-disable-line react-hooks/exhaustive-deps
  const open = !!at && options.length > 0 && closed !== `${at.start}:${at.q}`;
  useEffect(() => setActive(0), [at?.q]);

  const pick = (label: string) => {
    if (!at) return;
    const before = value.slice(0, at.start) + "@" + label + " ";
    onChange(before + value.slice(caret).replace(/^ /, ""));
    setCaret(before.length);
    place.current = before.length;
  };
  const sync = (e: React.SyntheticEvent<HTMLTextAreaElement>) => setCaret(e.currentTarget.selectionStart ?? 0);

  return (
    <div className="mention-box">
      {open && (
        <ul className="mlist" role="listbox" id="mention-list" aria-label="Members"
          // keep the focus (and the iPhone keyboard) in the box while a row is pressed
          onMouseDown={(e) => e.preventDefault()} onPointerDown={(e) => e.preventDefault()}>
          {options.map((x, i) => (
            <li key={x.id} id={`mention-${i}`} role="option" aria-selected={i === active} className={i === active ? "on" : ""} onClick={() => pick(x.label)}>
              {x.label}
            </li>
          ))}
        </ul>
      )}
      <textarea
        {...rest}
        ref={ref}
        value={value}
        aria-autocomplete={mentions ? "list" : undefined}
        aria-expanded={mentions ? open : undefined}
        aria-controls={open ? "mention-list" : undefined}
        aria-activedescendant={open ? `mention-${active}` : undefined}
        onChange={(e) => { onChange(e.target.value); sync(e); }}
        onSelect={sync}
        onKeyDown={(e) => {
          if (open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            setActive((a) => (a + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
          } else if (open && (e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
            e.preventDefault();
            pick(options[active].label);
          } else if (open && e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setClosed(`${at!.start}:${at!.q}`);
          } else onKeyDown?.(e);
        }}
      />
    </div>
  );
}
