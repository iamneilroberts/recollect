import { useEffect, useState } from "react";
import { api, day, imgUrl, plural, setPhotoList, type ImgInfo } from "./api";

type Notice = {
  kind: "request" | "question"; id: string; photo: ImgInfo; from: string; created_at: number; new: boolean;
  person?: { id: string; name: string }; purpose?: "share" | "download"; share_title?: string | null; text?: string;
};
type Result = { done: string[]; skipped: { id: string; error: string }[] };

/** Allow or decline sharing requests, 50 at a time (the server's cap). Returns the ids that went through and the rest. */
export async function decideMany(ids: string[], decision: "approve" | "deny") {
  const out: Result = { done: [], skipped: [] };
  for (let i = 0; i < ids.length; i += 50) {
    const r = await api<Result>("POST", "/api/requests/bulk", { ids: ids.slice(i, i + 50), decision });
    out.done.push(...r.done);
    out.skipped.push(...r.skipped);
  }
  return out;
}

/** Asks before more than one request is allowed at once. */
export const okToAllow = (n: number) => n < 2 || confirm(`Allow ${n} requests? The photos can then leave the vault in a link or download.`);
/** What to say about requests a bulk decision skipped (decided meanwhile, or no longer waiting on that person). */
export const skippedNote = (r: Result) => (r.skipped.length ? `${r.skipped.length} ${r.skipped.length === 1 ? "was" : "were"} no longer waiting.` : "");

const what = (n: Notice) =>
  n.kind === "question" ? `${n.from} asked: “${n.text}”`
  : n.purpose === "download" ? `${n.from} wants to download a photo of ${n.person!.name}`
  : `${n.from} wants to share a photo of ${n.person!.name} in ${n.share_title ? `“${n.share_title}”` : "a link"}`;

/** Home: sharing requests and questions waiting on you. New ones open in full once; after that, one line. compact, for the
 *  top of the members' feed: shorter words, and only the newest one opens. */
export function HomeNotices({ compact = false }: { compact?: boolean }) {
  const [items, setItems] = useState<Notice[]>([]);
  const [show, setShow] = useState<"new" | "all" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    api<{ items: Notice[] }>("GET", "/api/home/notices").then((r) => {
      setItems(r.items);
      const fresh = r.items.filter((x) => x.new);
      if (!fresh.length) return;
      setShow("new");
      api("POST", "/api/home/notices/seen", { at: Math.max(...fresh.map((x) => x.created_at)) }).catch(() => {});
    }).catch(() => {});
  }, []);

  async function act(list: Notice[], decision: "approve" | "deny") {
    setBusy(true);
    setError("");
    try {
      const reqs = list.filter((x) => x.kind === "request").map((x) => x.id);
      const qs = decision === "deny" ? list.filter((x) => x.kind === "question").map((x) => x.id) : [];
      if (decision === "approve" && !okToAllow(reqs.length)) return;
      const drop = (ids: string[]) => setItems((l) => l.filter((x) => !ids.includes(x.id)));
      const r = reqs.length ? await decideMany(reqs, decision) : { done: [], skipped: [] };
      drop([...r.done, ...r.skipped.map((s) => s.id)]); // skipped ones can't be decided here any more
      setError(skippedNote(r));
      // a question has no "no": Dismiss (not Decline) skips it, as the help feed's Skip does
      await Promise.all(qs.map((id) => api("POST", "/api/feed/skip", { key: `q:${id}` })));
      drop(qs);
    } catch (e) {
      setError(`That did not work (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  const fresh = items.filter((x) => x.new);
  const shown = show === "new" ? (compact ? fresh.slice(0, 1) : fresh) : items; // compact: the newest one, so the feed still shows
  if (!items.length) return null;
  const nReq = items.filter((x) => x.kind === "request").length, nQ = items.length - nReq;
  if (!show || !shown.length)
    return (
      <p className="notices-line">
        <button className="linkish" onClick={() => setShow("all")}>
          {[nReq && plural(nReq, compact ? "request" : "pending request"), nQ && (compact ? plural(nQ, "question") : plural(nQ, "question for you", "questions for you"))].filter(Boolean).join(" · ")} →
        </button>
      </p>
    );
  const reqs = shown.filter((x) => x.kind === "request"), qs = shown.filter((x) => x.kind === "question");
  return (
    <section className="card notices" aria-label="Waiting on you">
      <h3>{show === "new" ? "New since you last looked" : "Waiting on you"}</h3>
      {error && <p className="error">{error}</p>}
      <div className="changes" onClickCapture={() => setPhotoList(shown.map((x) => x.photo.id))}>
        {shown.map((n) => (
          <div key={n.kind + n.id} className="change">
            <a href={`#/photo/${n.photo.id}`} className="cthumb" aria-label="Open photo">
              <img src={imgUrl("thumb", n.photo)} style={{ transform: `rotate(${n.photo.rotation}deg)` }} alt="" loading="lazy" />
            </a>
            <div className="cbody">
              <p className="cdiff">{what(n)}</p>
              <p className="sub">{day(n.created_at)}</p>
              <div className="row">
                {n.kind === "request"
                  ? <button className="big primary" disabled={busy} onClick={() => act([n], "approve")}>Allow</button>
                  : <a className="big btnlink primary" href={`#/photo/${n.photo.id}`}>Answer</a>}
                <button className="big" disabled={busy} onClick={() => act([n], "deny")}>{n.kind === "request" ? "Decline" : "Dismiss"}</button>
              </div>
            </div>
          </div>
        ))}
      </div>
      <div className="row">
        {reqs.length > 1 && <button className="big" disabled={busy} onClick={() => act(reqs, "approve")}>Allow all ({reqs.length})</button>}
        {reqs.length > 1 && <button className="big" disabled={busy} onClick={() => act(reqs, "deny")}>Decline all ({reqs.length})</button>}
        {qs.length > 1 && <button className="big" disabled={busy} onClick={() => act(qs, "deny")}>Dismiss all questions ({qs.length})</button>}
        {compact && show === "new" && items.length > shown.length && <button className="linkish" onClick={() => setShow("all")}>{items.length - shown.length} more</button>}
        <button className="linkish" onClick={() => setShow(null)}>Hide</button>
      </div>
    </section>
  );
}
