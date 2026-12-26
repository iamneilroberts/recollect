// The People page's three views: the list, the wall of faces, and who appears with whom.
export function PeopleViews({ cur }: { cur: "list" | "wall" | "connections" }) {
  const v: [typeof cur, string, string][] = [["list", "#/people", "List"], ["wall", "#/wall", "Faces"], ["connections", "#/connections", "Connections"]];
  return (
    <div className="chips viewtabs">
      {v.map(([k, href, label]) => <a key={k} className={"chip" + (k === cur ? " on" : "")} href={href} aria-current={k === cur ? "page" : undefined}>{label}</a>)}
    </div>
  );
}
