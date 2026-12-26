import { useCallback, useEffect, useState } from "react";
import { api, day, imgUrl, setPhotoList, type EgressPerson, type EgressRequest, type PhotoEgress, type Pref } from "./api";
import { decideMany, okToAllow, skippedNote } from "./Notices";

const PREF: Record<Pref, string> = { allow: "Allow", ask: "Ask me", never: "Never" };
/** #14: the current choice in plain words, for the one-line summary on a person's page. */
const SAID: Record<Pref, string> = { allow: "Can be shared", ask: "Ask me first", never: "Never shared" };
const STATE = { allowed: "Can be shared", pending: "Waiting for an OK", blocked: "Won't be shared" } as const;
const said = (p: EgressPerson) =>
  p.override === "allow" ? "said yes for this photo" : p.override === "deny" ? "said no for this photo"
  : p.decision === "ask" ? "wants to be asked" : p.decision === "never" ? "never shares" : "allows sharing";

const and = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);
/** Someone who wants to be asked and has no yes or no for this photo yet. */
const waiting = (p: EgressPerson) => !p.override && p.decision === "ask";

/** Who is in this photo and whether each lets it leave the vault. Allow / Decline show where your OK is needed;
 * anywhere else you may decide, behind a small "Change". */
export function PhotoSharing({ id }: { id: string }) {
  const [e, setE] = useState<PhotoEgress | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    api<PhotoEgress>("GET", `/api/photos/${id}/egress`).then(setE).catch((x) => setError(`Could not load sharing (${x.message})`));
  }, [id]);

  async function decide(person_id: string, decision: "allow" | "deny" | null) {
    setBusy(true);
    setError("");
    try {
      setE(await api<PhotoEgress>("PUT", `/api/photos/${id}/egress`, { person_id, decision }));
    } catch (x) {
      setError(`Could not change that (${(x as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  if (!e) return error ? <p className="error">{error}</p> : null;
  const mine = e.people.filter((p) => p.can_edit && waiting(p)).map((p) => p.name);
  const others = e.people.filter(waiting).map((p) => p.name);
  const head = e.state !== "pending" ? STATE[e.state] : mine.length ? `Waiting for your OK for ${and(mine)}` : others.length ? `Waiting for an OK for ${and(others)}` : STATE.pending;
  return (
    <section className="card sharing">
      <h3>{head}</h3>
      {e.people.length === 0 && <p className="sub">No one is tagged, so links can show it.</p>}
      {error && <p className="error">{error}</p>}
      <ul className="eglist">
        {e.people.map((p) => (
          <li key={p.person_id}>
            <span><strong>{p.name}</strong> <span className="sub">{said(p)}</span></span>
            {p.can_edit && !waiting(p) && !open.has(p.person_id) && (
              <span className="row">
                <button className="linkish" onClick={() => setOpen((s) => new Set(s).add(p.person_id))}>Change</button>
                {p.override && <button className="linkish" disabled={busy} onClick={() => decide(p.person_id, null)}>Use their usual setting ({PREF[p.pref]})</button>}
              </span>
            )}
            {p.can_edit && (waiting(p) || open.has(p.person_id)) && (
              <span className="row">
                <button className={"big" + (p.override === "allow" ? " primary" : "")} disabled={busy} aria-pressed={p.override === "allow"} onClick={() => decide(p.person_id, "allow")}>Allow</button>
                <button className={"big" + (p.override === "deny" ? " primary" : "")} disabled={busy} aria-pressed={p.override === "deny"} onClick={() => decide(p.person_id, "deny")}>Decline</button>
                {p.override && <button className="linkish" disabled={busy} onClick={() => decide(p.person_id, null)}>Use their usual setting ({PREF[p.pref]})</button>}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

type PersonEgress = { egress_pref?: Pref | null; effective_pref?: Pref; steward_email?: string | null; can_edit_egress?: boolean };

/** The person page's standing sharing preference, and (admin only) who decides for them. */
export function PersonSharing({ id, name, p, admin, onSaved }: { id: string; name: string; p: PersonEgress; admin: boolean; onSaved: () => void | Promise<void> }) {
  const [steward, setSteward] = useState(p.steward_email ?? "");
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false); // #14: one line until "Change"
  if (!p.can_edit_egress) return null;

  const save = async (body: object, done: string) => {
    setError("");
    try {
      await api("PATCH", `/api/people/${id}`, body);
      setMsg(done);
      await onSaved();
    } catch (x) {
      setError(`Could not save (${(x as Error).message})`);
    }
  };
  const isDefault = p.egress_pref == null;
  if (!open) return (
    <p>
      <strong>Sharing:</strong> {p.effective_pref ? SAID[p.effective_pref] : "Not set"}{isDefault ? " (default)" : ""} · <button className="linkish" onClick={() => setOpen(true)} aria-label={`Change sharing for ${name}`}>Change</button>
    </p>
  );
  return (
    <section className="card">
      <h3>Sharing</h3>
      <p className="hint">Can photos of {name} leave the vault in a link or download? "Ask me" holds each photo until someone OKs it.</p>
      <div className="row prefs">
        {(Object.keys(PREF) as Pref[]).map((k) => (
          <button key={k} className={"big" + (p.effective_pref === k ? " primary" : "")} aria-pressed={p.effective_pref === k} onClick={() => save({ egress_pref: k }, "Saved. Links change right away.")}>
            {PREF[k]}{isDefault && p.effective_pref === k ? " (default)" : ""}
          </button>
        ))}
      </div>
      {!isDefault && <button className="linkish" onClick={() => save({ egress_pref: null }, "Back to the default.")}>Use the default</button>}
      {admin && (
        <form onSubmit={(e) => { e.preventDefault(); save({ steward_email: steward.trim() || null }, "Saved."); }}>
          <label>Who allows {name}'s photos to be shared? Leave blank for an admin.<input type="email" value={steward} onChange={(e) => { setSteward(e.target.value); setMsg(""); }} placeholder="name@example.com" /></label>
          <button className="big">Save</button>
        </form>
      )}
      {msg && <p className="hint">{msg}</p>}
      {error && <p className="error">{error}</p>}
      <p><button className="big" onClick={() => { setOpen(false); setMsg(""); }}>Done</button></p>
    </section>
  );
}

/** Photos waiting for your OK before they leave the vault. */
export function Requests() {
  const [list, setList] = useState<EgressRequest[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const load = useCallback(() => {
    api<{ requests: EgressRequest[] }>("GET", "/api/requests").then((r) => setList(r.requests)).catch((e) => setError(`Could not load requests (${e.message})`));
  }, []);
  useEffect(load, [load]);

  async function decide(r: EgressRequest, decision: "approve" | "deny") {
    setBusy(r.id);
    setError("");
    try {
      await api("POST", `/api/requests/${r.id}`, { decision });
      setList((l) => l?.filter((x) => x.id !== r.id) ?? null);
      setPicked((s) => { const n = new Set(s); n.delete(r.id); return n; });
    } catch (e) {
      setError(`That did not work (${(e as Error).message})`);
    } finally {
      setBusy(null);
    }
  }

  async function decideSelected(decision: "approve" | "deny") {
    if (decision === "approve" && !okToAllow(picked.size)) return;
    setBusy("bulk");
    setError("");
    try {
      const r = await decideMany([...picked], decision);
      const gone = new Set([...r.done, ...r.skipped.map((s) => s.id)]);
      setList((l) => l?.filter((x) => !gone.has(x.id)) ?? null);
      setPicked(new Set());
      setError(skippedNote(r));
    } catch (e) {
      setError(`That did not work (${(e as Error).message})`);
    } finally {
      setBusy(null);
    }
  }
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n; });
  const all = !!list?.length && list.every((r) => picked.has(r.id));

  return (
    <main className="page">
      <p><a href="#/review">← Review</a></p>
      <h2>Allow sharing</h2>
      <p className="hint">Someone tried to share or download these. Each waits for an OK for the person named.</p>
      {error && <p className="error">{error}</p>}
      {list && list.length === 0 && <p className="empty">Nothing waiting for you.</p>}
      {list && list.length > 1 && (
        <div className="row">
          <label className="check"><input type="checkbox" checked={all} onChange={() => setPicked(all ? new Set() : new Set(list.map((r) => r.id)))} /> Select all</label>
          <button className="big primary" disabled={!picked.size || busy !== null} onClick={() => decideSelected("approve")}>Allow selected{picked.size ? ` (${picked.size})` : ""}</button>
          <button className="big" disabled={!picked.size || busy !== null} onClick={() => decideSelected("deny")}>Decline selected{picked.size ? ` (${picked.size})` : ""}</button>
        </div>
      )}
      <div className="changes" onClickCapture={() => list && setPhotoList(list.map((r) => r.photo.id))}>
        {list?.map((r) => (
          <div key={r.id} className="change">
            {list.length > 1 && <input type="checkbox" checked={picked.has(r.id)} onChange={() => toggle(r.id)} aria-label={`Select ${r.person.name}'s request`} />}
            <a href={`#/photo/${r.photo.id}`} className="cthumb" aria-label="Open photo">
              <img src={imgUrl("thumb", r.photo)} style={{ transform: `rotate(${r.photo.rotation}deg)` }} alt="" loading="lazy" />
            </a>
            <div className="cbody">
              <strong>{r.person.name}</strong>
              <p className="cdiff">
                {r.from} {r.purpose === "download" ? "wants to download the original" : `shared ${r.share_title ? `"${r.share_title}"` : "a link"}`}
              </p>
              <p className="sub">{day(r.created_at)}</p>
              <div className="row">
                <button className="big primary" disabled={busy === r.id || busy === "bulk"} onClick={() => decide(r, "approve")}>Allow</button>
                <button className="big" disabled={busy === r.id || busy === "bulk"} onClick={() => decide(r, "deny")}>Decline</button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </main>
  );
}
