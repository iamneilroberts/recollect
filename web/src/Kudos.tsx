import { plural } from "./api";

// Kudos: the family's week and badges. Only people who did something show, at most three per category, with no
// ranks or zeros: it thanks helpers rather than ranking them.

export type Helper = { name: string; n: number; fresh?: number };
export type Week = {
  from: number; to: number;
  totals: { faces: number; dates: number; places: number; questions: number };
  categories: { id: string; title: string; people: Helper[] }[];
  solved: { name: string; days: number } | null;
};
export type Badge = { id: string; title: string; about: string; earned_at: number; new?: boolean };
export type Kudos = { week: Week; badges: Badge[] };

export const tz = () => new Date().getTimezoneOffset();

const WHAT: Record<string, (h: Helper) => string> = {
  keeper: (h) => `${plural(h.n, "thing")} from memory`,
  faces: (h) => `${plural(h.n, "face")}${h.fresh ? ` · ${h.fresh} from memory` : ""}`,
  dates: (h) => `${plural(h.n, "date")}${h.fresh ? ` · ${h.fresh} from memory` : ""}`, // one date given to many photos at once is one
  places: (h) => `${plural(h.n, "place")}${h.fresh ? ` · ${h.fresh} from memory` : ""}`,
  questions: (h) => plural(h.n, "question"),
};

/** "This week the family named 48 faces, dated 12 photos and answered 3 questions." Empty when nothing yet. */
export function weekLine(w: Week) {
  const t = w.totals;
  const parts = [
    t.faces && `named ${plural(t.faces, "face")}`, t.dates && `dated ${plural(t.dates, "photo")}`,
    t.places && `added places to ${plural(t.places, "photo")}`, t.questions && `answered ${plural(t.questions, "question")}`,
  ].filter(Boolean) as string[];
  if (!parts.length) return "";
  return `This week the family ${parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`}.`;
}

/** The family's week: one line of totals, then who helped most in each category. */
export function FamilyWeek({ w }: { w: Week }) {
  const line = weekLine(w);
  if (!line) return <p className="sub">Nothing yet this week. <a href="#/feed/all">Help out</a> and it starts here.</p>;
  return (
    <div className="kweek">
      <p>{line}</p>
      {w.solved && <p className="sub">{w.solved.name} answered a question that had waited {plural(w.solved.days, "day")}.</p>}
      <ul className="kcats">
        {w.categories.map((c) => (
          <li key={c.id} className={c.id === "keeper" ? "keeper" : ""}>
            <span className="ktitle">{c.title}</span>
            {c.people.map((h, i) => (
              <span key={i} className={i === 0 ? "kfirst" : "kmore"}><b>{h.name}</b> <span className="sub">{WHAT[c.id]?.(h) ?? h.n}</span></span>
            ))}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Badges as small album-corner cards; the title says what, the line under says how. */
export function Badges({ list }: { list: Badge[] }) {
  return (
    <ul className="kbadges">
      {list.map((b) => <li key={b.id}><b>{b.title}</b><span className="sub">{b.about}</span></li>)}
    </ul>
  );
}
