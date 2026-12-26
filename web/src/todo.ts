import { api, type Change, type ReviewPhoto } from "./api";
import { groupChanges } from "./Details";

/** One "waiting for you" row. Same shape as GET /api/attention's cards, plus a short line under the title. */
export type Card = { kind: string; title: string; count: number; href: string; sub?: string;
  /** #25: what the member's help feed holds for this row (GET /api/attention counts with the feed's own filter) */
  feed?: number };

/** #4: the to-dos for everyone. The rest are admin tidying: folded away for admins (TodoList), hidden from members. */
export const MEMBER_TODOS = new Set(["faces", "asked", "requests", "changes", "basics", "questions"]);

/** The Review to-do list, built from the existing count endpoints. Also Home's fallback until /api/attention answers. */
export async function loadTodo(): Promise<{ cards: Card[]; photos: ReviewPhoto[] }> {
  const [rv, ch, fg, hy, sc, bf, sp, fb, at] = await Promise.all([
    api<{ photos: ReviewPhoto[]; totals: { auto?: number; requests?: number; unidentified?: number } }>("GET", "/api/review"),
    api<{ changes: Change[]; stale: number }>("GET", "/api/changes").catch(() => ({ changes: [], stale: 0 })),
    api<{ groups: number; to_name: number }>("GET", "/api/face-groups/count").catch(() => ({ groups: 0, to_name: 0 })),
    api<{ total: number }>("GET", "/api/hygiene/count").catch(() => ({ total: 0 })),
    api<{ count: number }>("GET", "/api/scenes/count").catch(() => ({ count: 0 })),
    api<{ last: { fixes: number; reverted: number } | null }>("GET", "/api/backfill").catch(() => ({ last: null })),
    api<{ count: number }>("GET", "/api/duplicates/count").catch(() => ({ count: 0 })),
    api<{ feedback: { status: string }[] }>("GET", "/api/admin/feedback").catch(() => ({ feedback: [] })), // admins only; 403 for members
    api<{ cards: Card[] }>("GET", "/api/attention").catch(() => null),
  ]);
  const fbNew = fb.feedback.filter((f) => f.status === "new").length;
  const toName = rv.totals?.unidentified ?? 0; // the one faces-to-name count (#19), same as Home, the tab badge and the Faces wall
  const first = rv.photos[0];
  const fromAt = (kind: string) => at?.cards.filter((c) => c.kind === kind) ?? []; // member to-dos only /api/attention counts
  const cards: Card[] = [
    ...fromAt("asked"),
    { kind: "faces", title: "Name faces", count: toName,
      href: fg.groups ? "#/review/unknown" : first ? `#/photo/${first.id}?review=1` : "#/review",
      sub: fg.groups ? `${fg.groups} group${fg.groups === 1 ? "" : "s"} of faces that look alike` : "Who is in these photos?" },
    { kind: "requests", title: "Allow sharing", count: rv.totals?.requests ?? 0, href: "#/review/requests", sub: "Someone asked to share a photo" },
    { kind: "changes", title: "Check AI guesses", count: groupChanges(ch.changes.filter((c) => !c.origin)).length, href: "#/review/changes", sub: "Recollect thinks it found a better answer",
      feed: at ? (at.cards.find((c) => c.kind === "changes")?.count ?? 0) : undefined }, // the feed has visitors' changes too
    ...fromAt("basics"),
    ...fromAt("questions"),
    { kind: "shared", title: "From shared albums", count: groupChanges(ch.changes.filter((c) => c.origin)).length, href: "#/review/changes?from=shared", sub: "Visitors to a shared link said who, where or when" },
    { kind: "recheck", title: "Photos with new info", count: ch.stale, href: "#/review", sub: "Look again with what we know now" },
    { kind: "auto", title: "Auto-tags", count: rv.totals?.auto ?? 0, href: "#/review/auto", sub: "Faces Recollect tagged on its own" },
    { kind: "overnight", title: "Fixed overnight", count: bf.last ? bf.last.fixes - bf.last.reverted : 0, href: "#/review/overnight", sub: "Check what Recollect changed last night" },
    { kind: "scenes", title: "Look-alike photos", count: sc.count, href: "#/review/scenes", sub: "Same spot? Copy the place or event" },
    { kind: "duplicates", title: "Possible duplicates", count: hy.total, href: "#/tidy", sub: "Places or people that may be the same" },
    // only while there are some: most families never scan a print twice
    ...(sp.count ? [{ kind: "same_print", title: "Same print scanned twice?", count: sp.count, href: "#/review/duplicates", sub: "Two scans that look alike" }] : []),
    ...(fbNew ? [{ kind: "feedback", title: "Problems and ideas", count: fbNew, href: "#/admin", sub: "Family feedback to read before it goes to GitHub" }] : []),
  ];
  return { cards, photos: rv.photos };
}
