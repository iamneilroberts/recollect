import { useCallback, useEffect, useState } from "react";
import { api, scans, setAdminTools, useMe, type ImgInfo, type ListMeta, type Privacy } from "./api";
import { PhotoGrid } from "./Details";
import { StationKeys } from "./Station";
import { FeedbackAdmin, FeedbackLink } from "./Feedback";
import { AdjustSwitch } from "./Adjust";
import { ThemeSetting } from "./Theme";
import { InviteButton, JoinRequests } from "./Join";
import { refreshUnread } from "./Activity";
import { PhoneNotifications, zone } from "./Notifications";
import { startTour } from "./Tour";

type Prefs = { share_request: boolean; question: boolean; family_week: boolean;
  activity_reaction: boolean; activity_comment: boolean; activity_edit: boolean; activity_face_confirmed: boolean; activity_mention: boolean;
  email_reaction: boolean; email_comment: boolean; email_edit: boolean; email_new_photo_of_me: boolean; email_join_request: boolean; email_mention: boolean;
  push_reaction: boolean; push_comment: boolean; push_edit: boolean; push_new_photo_of_me: boolean; push_mention: boolean };
const NOTIFY: [keyof Prefs, string][] = [
  ["share_request", "Someone wants to share a photo of you"],
  ["question", "The family has a question for you"],
];
/** The weekly recap first (the main email offer), then activity in one email a day at most (notify.ts); all off until turned on. */
const EMAIL_ABOUT: [keyof Prefs, string][] = [
  ["family_week", "A weekly family recap, Sunday mornings: new photos, photos of you, comments and reactions"],
  ["email_comment", "Comments and answers on photos of you"],
  ["email_mention", "Someone mentions you"],
  ["email_reaction", "Reactions to photos of you"],
  ["email_new_photo_of_me", "New photos of you (someone tags you)"],
  ["email_edit", "Captions, dates and places added to photos of you"],
];
/** What the Activity page and its bell show (activity.ts). */
const ACTIVITY: [keyof Prefs, string][] = [
  ["activity_reaction", "Reactions to photos of you"],
  ["activity_comment", "Comments and answers on photos of you"],
  ["activity_edit", "Captions, dates and places added to photos of you"],
  ["activity_face_confirmed", "Someone tags you in a photo"],
  ["activity_mention", "Someone mentions you"],
];

/** The home-screen app, where the sign-out page would be a dead end with no address bar to leave it. */
const standalone = matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;

/** My email choices, a way to my hidden photos, and (admins) the admin page. */
export function Settings() {
  const me = useMe();
  const admin = me?.role === "admin";
  const [n, setN] = useState<{ sending: boolean; prefs: Prefs } | null>(null);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<string | null>(null);

  useEffect(() => {
    api<{ sending: boolean; prefs: Prefs }>("GET", "/api/notify").then(setN).catch((e) => setError(`Could not load your email choices (${e.message})`));
  }, []);

  async function toggle(k: keyof Prefs, v: boolean) {
    setError("");
    try {
      setN(await api("PUT", "/api/notify", { [k]: v, tz: zone() }));
    } catch (e) {
      setError(`Could not save that (${(e as Error).message})`);
    }
  }
  async function showPreview() {
    setError("");
    try {
      const r = await api<{ subject: string | null; text?: string }>("GET", "/api/notify/preview");
      setPreview(r.subject ? `${r.subject}\n\n${r.text ?? ""}` : "Nothing to send you right now.");
    } catch (e) {
      setError(`Could not make a preview (${(e as Error).message})`);
    }
  }

  return (
    <main className="page">
      <h2>Settings</h2>
      <section className="card">
        <InviteButton />
        <p className="sub">Send a link to someone in the family, or a friend. They ask to join, and an admin says yes.</p>
      </section>
      <section className="card notify-list">
        <h3>Email me when…</h3>
        {n && !n.sending && <p className="sub">Email isn't turned on yet; your choices are saved for when it is.</p>}
        {n && NOTIFY.map(([k, label]) => (
          <label key={k}><input type="checkbox" checked={n.prefs[k]} onChange={(e) => toggle(k, e.target.checked)} /> {label}</label>
        ))}
        <button className="big" onClick={showPreview}>Preview my next email</button>
        {preview !== null && <pre className="notify-preview">{preview}</pre>}
        {error && <p className="error">{error}</p>}
      </section>
      {n && <section className="card notify-list">
        <h3>Email me about…</h3>
        <p className="sub">Besides the weekly recap, one email a day at most, only when there's something new.</p>
        {EMAIL_ABOUT.map(([k, label]) => (
          <label key={k}><input type="checkbox" checked={n.prefs[k]} onChange={(e) => toggle(k, e.target.checked)} /> {label}</label>
        ))}
        {admin && <label><input type="checkbox" checked={n.prefs.email_join_request} onChange={(e) => toggle("email_join_request", e.target.checked)} /> Someone asks to join (admins)</label>}
      </section>}
      <PhoneNotifications prefs={n?.prefs ?? null} toggle={(k, v) => toggle(k as keyof Prefs, v)} />
      {n && <section className="card notify-list">
        <h3>Show in Activity</h3>
        {ACTIVITY.map(([k, label]) => (
          <label key={k}><input type="checkbox" checked={n.prefs[k]} onChange={(e) => toggle(k, e.target.checked).then(refreshUnread)} /> {label}</label>
        ))}
      </section>}
      <section className="card notify-list">
        <h3>Appearance</h3>
        <ThemeSetting />
        {/* #22: from the real role, so the switch stays here while admin tools are off */}
        {(admin || me?.masked) && <>
          <label><input type="checkbox" checked={!me?.masked} onChange={(e) => setAdminTools(e.target.checked)} /> Show admin tools</label>
          <p className="sub">Turn off to see Recollect the way family members do, on this device only.</p>
        </>}
      </section>
      {scans(me) && <StationKeys />}
      <section className="card">
        <p><button className="linkish tour-again" onClick={startTour}>Take the tour</button></p>
        <p><a href="#/hidden">Hidden photos</a></p>
        {admin && <p><a href="#/admin">Admin: people with access</a></p>}
        <p><FeedbackLink /></p>
        {me && <p className="who">Signed in as {me.email}{!standalone && <> · <a href="/cdn-cgi/access/logout">Sign out</a></>}</p>}
      </section>
    </main>
  );
}

/** The Settings gear: the header's link, and Home's on phones, where the header hides it (#3). */
export const GearIcon = () => (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></svg>
);

type HiddenPhoto = ImgInfo & ListMeta & { hidden_by?: string; hidden_at?: number };

/** Photos hidden by me (all of them for admins). Opening one goes to the photo, where Unhide is. */
export function Hidden() {
  const [photos, setPhotos] = useState<HiddenPhoto[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api<{ photos: HiddenPhoto[] }>("GET", "/api/hidden").then((r) => setPhotos(r.photos)).catch((e) => setError(`Could not load hidden photos (${e.message})`));
  }, []);
  return (
    <main className="page">
      <p><a href="#/settings">← Settings</a></p>
      <h2>Hidden photos</h2>
      <p className="sub">Hidden photos are only visible to the person who hid them and the admins. Open one to unhide it.</p>
      {error && <p className="error">{error}</p>}
      {photos && photos.length === 0 && <p className="sub">No hidden photos.</p>}
      {photos && photos.length > 0 && (
        <PhotoGrid photos={photos} badge={(p) => ((p as HiddenPhoto).hidden_by ? <span className="badge eg">Hidden by {(p as HiddenPhoto).hidden_by}</span> : null)} />
      )}
    </main>
  );
}

/** #12: a hidden or sensitive photo says so on the photo itself, not at the bottom of its details. */
export function PrivacyBanner({ privacy }: { privacy?: Privacy }) {
  const me = useMe();
  if (!privacy || (!privacy.hidden && !privacy.sensitive)) return null;
  // the hider by first name, not email: "you", or the part before the @
  const who = !privacy.hidden_by ? null : privacy.hidden_by === me?.email ? "you" : privacy.hidden_by.split("@")[0];
  return (
    <p className="pbanner">
      {[privacy.hidden && (who ? `Hidden by ${who} · only ${who} and the admins can see it` : "Hidden · only the admins and whoever hid it can see it"),
        privacy.sensitive && "Sensitive: never shared or downloaded"].filter(Boolean).join(" · ")}
    </p>
  );
}

/** Hide / unhide and mark / clear sensitive, on the photo's Privacy panel (under "More"). */
export function PrivacyControls({ id, privacy, onChanged }: { id: string; privacy?: Privacy; onChanged: () => void | Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const me = useMe(), masked = !!me?.masked; // admin tools off: only what a member could do (#22)
  if (!privacy) return null;
  async function act(method: "POST" | "DELETE", what: "hide" | "unhide" | "sensitive") {
    setBusy(true);
    setError("");
    try {
      await api(method, `/api/photos/${id}/${what}`);
      await onChanged();
    } catch (e) {
      setError(`Could not do that (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {privacy.hidden ? (
        <>
          <p className="sub">Hidden{privacy.hidden_by ? ` by ${privacy.hidden_by}` : ""}. Only you and the admins can see it; it is hidden everywhere else and can't be shared.</p>
          {privacy.can_unhide && (!masked || privacy.hidden_by === me?.email) && <button className="big" disabled={busy} onClick={() => act("POST", "unhide")}>Unhide</button>}
        </>
      ) : (
        <>
          <p className="sub">Hide: only you and the admins can see it; it is hidden everywhere else and can't be shared.</p>
          {privacy.can_hide ? <button className="big" disabled={busy} onClick={() => act("POST", "hide")}>Hide this photo</button> : <p className="sub">Only someone tagged in the photo, or an admin, can hide it.</p>}
        </>
      )}
      <p className="sub">Sensitive: blurred in lists until tapped, and never shared or downloaded. Only an admin can clear it.</p>
      {privacy.sensitive ? (
        privacy.can_clear_sensitive && !masked && <button className="big" disabled={busy} onClick={() => act("DELETE", "sensitive")}>Clear sensitive</button>
      ) : (
        <button className="big" disabled={busy} onClick={() => act("POST", "sensitive")}>Mark as sensitive</button>
      )}
      {error && <p className="error">{error}</p>}
    </>
  );
}

type User = { email: string; role: "admin" | "member"; person_id: string | null; person_name: string | null; created_at: number };
type Who = { id: string; display_name: string; steward_email: string | null; linked_email: string | null };

/** Admin only: who can sign in, which person each is, and who decides for people without an account. */
export function Admin() {
  const [users, setUsers] = useState<User[]>([]);
  const [people, setPeople] = useState<Who[]>([]);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"admin" | "member">("member");
  const [pid, setPid] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await api<{ users: User[]; people: Who[] }>("GET", "/api/admin/users");
      setUsers(r.users);
      setPeople(r.people);
      setError("");
    } catch (e) {
      setError(`Could not load this page (${(e as Error).message}). It is for admins only.`);
    }
    setReady(true);
  }, []);
  useEffect(() => { load(); }, [load]);

  const run = async (fn: () => Promise<unknown>) => {
    setError("");
    try { await fn(); await load(); } catch (e) { setError((e as Error).message); await load(); }
  };
  const members = users.map((u) => u.email);

  return (
    <main className="page">
      <p><a href="#/settings">← Settings</a></p>
      <h2>Admin</h2>
      {error && <p className="error">{error}</p>}
      {ready && (
        <>
          <JoinRequests people={people} onChange={load} />
          <FeedbackAdmin />
          <AdjustSwitch />
          <section className="card">
            <h3>People with access ({users.length})</h3>
            {users.map((u) => (
              <div className="admin-row" key={u.email}>
                <strong>{u.email}</strong>
                <select aria-label={`Role of ${u.email}`} value={u.role} onChange={(e) => run(() => api("PATCH", `/api/admin/users/${encodeURIComponent(u.email)}`, { role: e.target.value }))}>
                  <option value="member">Member</option>
                  <option value="admin">Admin</option>
                </select>
                <select aria-label={`Person for ${u.email}`} value={u.person_id ?? ""} onChange={(e) => run(() => api("PATCH", `/api/admin/users/${encodeURIComponent(u.email)}`, { person_id: e.target.value || null }))}>
                  <option value="">Not linked to a person</option>
                  {people.map((p) => (
                    <option key={p.id} value={p.id} disabled={!!p.linked_email && p.linked_email !== u.email}>{p.display_name}{p.linked_email && p.linked_email !== u.email ? ` (already ${p.linked_email})` : ""}</option>
                  ))}
                </select>
                <button className="linkish" onClick={() => confirm(`Remove ${u.email}? Their tags, notes and albums stay.`) && run(() => api("DELETE", `/api/admin/users/${encodeURIComponent(u.email)}`))}>Remove</button>
              </div>
            ))}
          </section>
          <section className="card">
            <h3>Add someone</h3>
            <form className="admin-row" onSubmit={(e) => { e.preventDefault(); run(async () => { await api("POST", "/api/admin/users", { email: email.trim(), role, person_id: pid || null }); setEmail(""); setPid(""); }); }}>
              <input type="email" required placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} />
              <select aria-label="Role" value={role} onChange={(e) => setRole(e.target.value as "admin" | "member")}>
                <option value="member">Member</option>
                <option value="admin">Admin</option>
              </select>
              <select aria-label="Person (optional)" value={pid} onChange={(e) => setPid(e.target.value)}>
                <option value="">Person (optional)</option>
                {people.filter((p) => !p.linked_email).map((p) => <option key={p.id} value={p.id}>{p.display_name}</option>)}
              </select>
              <button className="big primary" type="submit">Add</button>
            </form>
          </section>
          <section className="card">
            <h3>Who decides for people without an account</h3>
            <p className="sub">This member says yes or no when someone wants to share a photo of them.</p>
            {people.filter((p) => !p.linked_email).map((p) => (
              <div className="admin-row" key={p.id}>
                <strong>{p.display_name}</strong>
                <select aria-label={`Who decides for ${p.display_name}`} value={p.steward_email ?? ""} onChange={(e) => run(() => api("PATCH", `/api/people/${encodeURIComponent(p.id)}`, { steward_email: e.target.value || null }))}>
                  <option value="">No one</option>
                  {members.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </div>
            ))}
            {people.every((p) => p.linked_email) && <p className="sub">Everyone has an account.</p>}
          </section>
          <section className="card">
            <h3>App settings</h3>
            <p><a href="#/review/auto">Auto-tag level</a></p>
          </section>
        </>
      )}
    </main>
  );
}
