import { plural, useMe } from "./api";

// The People page's four views: the wall of faces (where People opens, #13), the list, who appears with whom, and everyone's lifeline.
export function PeopleViews({ cur }: { cur: "list" | "wall" | "connections" | "lifelines" }) {
  const v: [typeof cur, string, string][] = [["wall", "#/wall", "Faces"], ["list", "#/people", "List"], ["connections", "#/connections", "Connections"], ["lifelines", "#/lifelines", "Lifelines"]];
  return (
    <div className="chips viewtabs">
      {v.map(([k, href, label]) => <a key={k} className={"chip" + (k === cur ? " on" : "")} href={href} aria-current={k === cur ? "page" : undefined}>{label}</a>)}
    </div>
  );
}

/** "Name 12 unknown faces →" as one line, with the shared faces-to-name count. Members get the one-at-a-time feed (#25);
 *  admins the look-alike groups, or Review's photos when there are no groups. */
export function NameFacesLink({ n, groups }: { n: number; groups: number }) {
  const admin = useMe()?.role === "admin";
  return n > 0 ? <a href={!admin ? "#/feed/faces" : groups ? "#/review/unknown" : "#/review"}>Name {plural(n, "unknown face")} →</a> : null;
}
