// The People page's four views: the list, the wall of faces, who appears with whom, and everyone's lifeline.
export function PeopleViews({ cur }: { cur: "list" | "wall" | "connections" | "lifelines" }) {
  const v: [typeof cur, string, string][] = [["list", "#/people", "List"], ["wall", "#/wall", "Faces"], ["connections", "#/connections", "Connections"], ["lifelines", "#/lifelines", "Lifelines"]];
  return (
    <div className="chips viewtabs">
      {v.map(([k, href, label]) => <a key={k} className={"chip" + (k === cur ? " on" : "")} href={href} aria-current={k === cur ? "page" : undefined}>{label}</a>)}
    </div>
  );
}
