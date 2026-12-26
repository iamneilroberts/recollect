import { useCallback, useEffect, useState } from "react";
import { api, plural, useMe } from "./api";

// Family goals on a batch ("Name everyone in Grandma's album": 142 of 300 faces named), and who helped on a photo.
// Cooperative only: the family works toward a goal together and everyone who helped is thanked.

export type Kind = "faces" | "dates" | "places";
export type Goal = {
  id: string; batch_id: string; batch_title: string; kind: Kind; title: string; done: number; total: number; auto?: number;
  done_at: number | null; created_at: number; created_by: string; can_remove: boolean; thanks: string[] | null;
};
const UNIT: Record<Kind, (n: number, total: number) => string> = {
  faces: (n, t) => `${n} of ${t} faces named`,
  dates: (n, t) => `${n} of ${t} photos dated`,
  places: (n, t) => `${n} of ${t} photos with a place`,
};
const NONE: Record<Kind, string> = { faces: "No faces found in this batch yet.", dates: "No photos in this batch yet.", places: "No photos in this batch yet." };
const SET: [Kind, string][] = [["faces", "Name everyone"], ["dates", "Date every photo"], ["places", "Add a place to every photo"]];
/** Where to help: the help feed, just this batch's cards. */
const helpHref = (g: Goal) => `#/feed/${g.kind === "faces" ? "faces" : "basics"}?batch=${encodeURIComponent(g.batch_id)}`;

/** "Ella", "Ella and Kat", "Ella, Kat and Neil" */
export const names = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

export function GoalRow({ g, onRemove }: { g: Goal; onRemove?: () => void }) {
  const pct = g.total ? Math.round((g.done / g.total) * 100) : 0;
  const me = useMe(); // admin tools off: only the goal's setter sees Remove (#22)
  return (
    <li className={"goal" + (g.done_at ? " done" : "")}>
      <b>{g.title}</b>
      {g.done_at ? (
        <span className="sub">Done!{g.thanks?.length ? ` Thanks to ${names(g.thanks)}.` : " Thank you, everyone."}</span>
      ) : (
        <>
          <span className="gbar" role="progressbar" aria-valuemin={0} aria-valuemax={g.total} aria-valuenow={g.done} aria-label={g.title}><span style={{ width: `${pct}%` }} /></span>
          <span className="sub">{g.total ? UNIT[g.kind](g.done, g.total) : NONE[g.kind]}</span>
          <span className="gacts">
            {g.total > g.done + (g.auto ?? 0) && <a className="btnlink" href={helpHref(g)}>Help with this</a>}
            {!!g.auto && <a className="btnlink" href="#/review/auto">Check {plural(g.auto, "auto-tag")}</a>}
            {onRemove && g.can_remove && (!me?.masked || g.created_by === me.email) && <button className="linkish" onClick={onRemove}>Remove goal</button>}
          </span>
        </>
      )}
    </li>
  );
}

/** Home: the family's open goals, and the ones just reached. Nothing when there are none. */
export function HomeGoals() {
  const [goals, setGoals] = useState<Goal[]>([]);
  useEffect(() => { api<{ goals: Goal[] }>("GET", "/api/goals").then((r) => setGoals(r.goals)).catch(() => {}); }, []);
  if (!goals.length) return null;
  return (
    <>
      <h3>Family goals</h3>
      <ul className="goals">{goals.map((g) => <GoalRow key={g.id} g={g} />)}</ul>
    </>
  );
}

/** The batch page: this batch's goals, and buttons to set the ones it does not have open. */
export function BatchGoals({ batchId }: { batchId: string }) {
  const [goals, setGoals] = useState<Goal[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    api<{ goals: Goal[] }>("GET", `/api/goals?batch_id=${encodeURIComponent(batchId)}`).then((r) => setGoals(r.goals)).catch(() => setGoals([]));
  }, [batchId]);
  useEffect(load, [load]);
  const act = (p: Promise<unknown>) => p.then(() => { setError(""); load(); }).catch((e) => {
    const m = (e as Error).message;
    setError(m === "Already done" ? "Already done: nothing in this batch is left for that goal." : `That didn't work (${m})`);
  });
  if (!goals) return null;
  const open = new Set(goals.filter((g) => !g.done_at).map((g) => g.kind));
  const free = SET.filter(([k]) => !open.has(k));
  return (
    <section className="card goalcard" aria-label="Family goals">
      <h3>Family goals</h3>
      {goals.length > 0 && <ul className="goals">{goals.map((g) => <GoalRow key={g.id} g={g} onRemove={() => act(api("DELETE", `/api/goals/${g.id}`))} />)}</ul>}
      {free.length > 0 && (
        <>
          <p className="sub">{goals.length ? "Set another goal:" : "Set a goal for the family to work on together:"}</p>
          <div className="row">
            {free.map(([k, label]) => <button key={k} className="big" onClick={() => act(api("POST", "/api/goals", { batch_id: batchId, kind: k }))}>{label}</button>)}
          </div>
        </>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

export type Credit = { name: string; did: ("faces" | "date" | "place")[] };
const VERB = { faces: "identified", date: "dated", place: "placed" } as const;

/** "Identified by Ella · Dated by Kat · Place by Neil"; one person who did several: "Identified and dated by Ella". */
export function creditLine(credits: Credit[]) {
  const groups = new Map<string, { did: Credit["did"]; who: string[] }>();
  for (const c of credits) {
    const k = c.did.join();
    groups.set(k, { did: c.did, who: [...(groups.get(k)?.who ?? []), c.name] });
  }
  return [...groups.values()].map(({ did, who }) => {
    const what = did.length === 1 && did[0] === "place" ? "place" : names(did.map((d) => VERB[d]));
    return `${what[0].toUpperCase()}${what.slice(1)} by ${names(who)}`;
  }).join(" · ");
}

export function Credits({ credits }: { credits?: Credit[] }) {
  return credits?.length ? <p className="sub credits">{creditLine(credits)}</p> : null;
}
