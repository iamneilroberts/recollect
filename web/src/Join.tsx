import { useEffect, useState } from "react";
import { api, day, getMe } from "./api";

const RELATIONS = ["Child", "Grandchild", "Parent", "Sibling", "Cousin", "Aunt/Uncle", "Niece/Nephew", "In-law", "Spouse/Partner", "Friend", "Other"];
const REF_KEY = "joinRef";

// An invite link is /join?ref=<code>: a real path and query, because Cloudflare Access sends people back to the address
// they asked for after sign-in, query included, but drops the #. Keep the code until the request is sent, then tidy the
// address back to the app's (other query values stay, e.g. the dev mock's ?as=).
{
  const u = new URL(location.href), ref = u.searchParams.get("ref");
  if (ref || u.pathname === "/join") {
    if (ref && /^[A-Za-z0-9_-]{10,64}$/.test(ref)) try { localStorage.setItem(REF_KEY, ref); } catch { /* private mode */ }
    u.searchParams.delete("ref");
    if (u.pathname === "/join") u.pathname = "/";
    history.replaceState(null, "", u.pathname + u.search + u.hash);
  }
}
const storedRef = () => { try { return localStorage.getItem(REF_KEY); } catch { return null; } };
const dropRef = () => { try { localStorage.removeItem(REF_KEY); } catch { /* private mode */ } };
if (storedRef()) getMe().then(dropRef, () => {}); // a member has no use for an invite code

type Req = { name: string; relation: string; detail: string | null; message: string | null; status: "pending" | "declined"; created_at: number };

/** Signed in through Access but not on the family list: ask to join, or see the request already sent. */
export function JoinRequest({ email }: { email: string }) {
  const [req, setReq] = useState<Req | null | undefined>(undefined); // undefined while loading
  const [editing, setEditing] = useState(false);
  const [inviter, setInviter] = useState<string | null>(null); // "" = a member with no name on file
  const [name, setName] = useState("");
  const [relation, setRelation] = useState("");
  const [detail, setDetail] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ref = storedRef();

  useEffect(() => {
    api<{ member: boolean; request: Req | null }>("GET", "/api/join/status").then((s) => {
      if (s.member) { dropRef(); location.replace("/#/"); return; } // approved meanwhile
      setReq(s.request);
      if (s.request) { setName(s.request.name); setRelation(s.request.relation); setDetail(s.request.detail ?? ""); setMessage(s.request.message ?? ""); }
    }).catch(() => setReq(null));
    if (ref) api<{ known: boolean; name: string | null }>("GET", `/api/join/ref/${encodeURIComponent(ref)}`)
      .then((r) => setInviter(r.known ? r.name ?? "" : null)).catch(() => {});
  }, []);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("POST", "/api/join/request", { name: name.trim(), relation, detail: detail.trim(), message: message.trim(), ref });
      dropRef();
      setReq({ name: name.trim(), relation, detail, message, status: "pending", created_at: Date.now() });
      setEditing(false);
    } catch (err) {
      const m = (err as Error).message;
      setError(m === "too_many_requests" ? "A lot of people are waiting to join right now. Please try again in a few days."
        : m === "declined" ? "This request can't be changed." : `That didn't go through (${m}). Please try again.`);
    } finally {
      setBusy(false);
    }
  }

  const declined = req?.status === "declined";
  const showForm = req === null || (editing && !declined);
  return (
    <main className="page notmember">
      <h1 className="wordmark">Recollect</h1>
      {req === undefined ? null : declined ? (
        <>
          <h2>Your request wasn't approved</h2>
          <p>Sorry, the family isn't adding this email right now. You can ask again in a month, or ask someone in the family to get in touch with whoever looks after Recollect.</p>
        </>
      ) : !showForm && req ? (
        <>
          <h2>Request sent</h2>
          <p>Thanks, {req.name}. An admin will look at your request. You'll be able to sign in here once you're approved.</p>
          <p className="sub">Sent {day(req.created_at)} · <button className="linkish" onClick={() => setEditing(true)}>Change my request</button></p>
        </>
      ) : (
        <>
          <h2>Ask to join the family album</h2>
          {inviter !== null && <p className="joininvited">Invited by {inviter || "a family member"}</p>}
          <p className="sub">Recollect is a private photo album for one family. Tell us who you are and an admin will add you.</p>
          <form className="joinform" onSubmit={send}>
            <label>Your email<input value={email} readOnly aria-readonly="true" /></label>
            <label>Your name<input required maxLength={80} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} /></label>
            <label>How are you related to the family?
              <select required value={relation} onChange={(e) => setRelation(e.target.value)}>
                <option value="" disabled>Choose one</option>
                {RELATIONS.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
            </label>
            <label>A little more (optional)<input maxLength={120} placeholder="e.g. Kat's cousin from Ohio" value={detail} onChange={(e) => setDetail(e.target.value)} /></label>
            <label>Message (optional)<textarea maxLength={1000} rows={3} value={message} onChange={(e) => setMessage(e.target.value)} /></label>
            {error && <p className="error">{error}</p>}
            <button className="big primary" type="submit" disabled={busy}>{req ? "Update my request" : "Send request"}</button>
            {req && <button className="linkish" type="button" onClick={() => setEditing(false)}>Cancel</button>}
          </form>
        </>
      )}
      <p className="sub"><a href="/cdn-cgi/access/logout">Sign in with a different email</a></p>
    </main>
  );
}

/** "Invite family & friends": the share sheet where there is one, else the link is copied. The link carries this
 * member's invite code, so a request to join says who invited them. compact: just "Invite" (the members' Home). */
export function InviteButton({ className = "", compact = false }: { className?: string; compact?: boolean }) {
  const [url, setUrl] = useState<string | null>(null);
  const [note, setNote] = useState("");
  // fetched ahead: iOS only opens the share sheet straight from a tap, not after waiting on the network
  useEffect(() => { api<{ url: string }>("GET", "/api/invite").then((r) => setUrl(r.url)).catch(() => {}); }, []);

  async function invite() {
    setNote("");
    try {
      const link = url ?? (await api<{ url: string }>("GET", "/api/invite")).url;
      const data = { title: "Recollect", text: "Join our family photo album on Recollect", url: link };
      if (navigator.share) {
        try { await navigator.share(data); return; } catch (e) { if ((e as Error).name === "AbortError") return; }
      }
      await navigator.clipboard.writeText(link);
      setNote("Link copied");
    } catch {
      setNote("Couldn't make the link. Try again.");
    }
  }
  return (
    <span className={`invite ${compact ? "compact " : ""}${className}`}>
      <button className="invitebtn" onClick={invite}>
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21v-1a6 6 0 0 1 12 0v1M19 8v6M16 11h6" />
        </svg>
        {compact ? "Invite" : "Invite family & friends"}
      </button>
      {note && <span className="sub" role="status"> {note}</span>}
    </span>
  );
}

type JoinReq = { email: string; name: string; relation: string; detail: string | null; message: string | null; invited_by: string | null; inviter_name: string | null; created_at: number };

/** Admin page: requests to join. Approve adds a member (optionally linked to a person); Decline closes it. */
export function JoinRequests({ people, onChange }: { people: { id: string; display_name: string; linked_email: string | null }[]; onChange: () => void }) {
  const [list, setList] = useState<JoinReq[] | null>(null);
  const [pick, setPick] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = () => api<{ requests: JoinReq[] }>("GET", "/api/admin/join-requests").then((r) => setList(r.requests)).catch((e) => setError(`Could not load requests (${e.message})`));
  useEffect(() => { load(); }, []);

  async function decide(r: JoinReq, what: "approve" | "decline") {
    if (what === "decline" && !confirm(`Decline ${r.name}'s request?`)) return;
    setBusy(true);
    setError("");
    try {
      await api("POST", `/api/admin/join-requests/${encodeURIComponent(r.email)}/${what}`, what === "approve" ? { person_id: pick[r.email] || null } : {});
      await load();
      if (what === "approve") onChange();
    } catch (e) {
      setError(`That didn't work (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  async function declineUninvited(n: number) {
    if (!confirm(`Decline ${n === 1 ? "the 1 request" : `all ${n} requests`} without an inviter? They can ask again in a month.`)) return;
    setBusy(true);
    setError("");
    try { await api("POST", "/api/admin/join-requests/decline-uninvited"); await load(); }
    catch (e) { setError(`That didn't work (${(e as Error).message})`); }
    finally { setBusy(false); }
  }

  if (!list) return error ? <p className="error">{error}</p> : null;
  const uninvited = list.filter((r) => !r.invited_by).length;
  return (
    <section className="card joinreqs">
      <h3>Requests to join ({list.length})</h3>
      {list.length === 0 && <p className="sub">No one is waiting.</p>}
      {uninvited > 1 && <p><button className="linkish" disabled={busy} onClick={() => declineUninvited(uninvited)}>Decline all {uninvited} without an inviter</button></p>}
      {list.map((r) => (
        <div className="joinreq" key={r.email}>
          <p><strong>{r.name}</strong> · {r.email}</p>
          <p className="sub">{r.relation}{r.detail ? `: ${r.detail}` : ""} · {day(r.created_at)}{r.invited_by && ` · Invited by ${r.inviter_name ?? r.invited_by}`}</p>
          {r.message && <p className="joinmsg">“{r.message}”</p>}
          <div className="admin-row">
            <select aria-label={`Person for ${r.name}`} value={pick[r.email] ?? ""} onChange={(e) => setPick({ ...pick, [r.email]: e.target.value })}>
              <option value="">Not linked to a person</option>
              {people.filter((p) => !p.linked_email).map((p) => <option key={p.id} value={p.id}>{p.display_name}</option>)}
            </select>
            <button className="big primary" disabled={busy} onClick={() => decide(r, "approve")}>Approve</button>
            <button className="big" disabled={busy} onClick={() => decide(r, "decline")}>Decline</button>
          </div>
        </div>
      ))}
      {error && <p className="error">{error}</p>}
    </section>
  );
}
