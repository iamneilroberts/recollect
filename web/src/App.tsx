import { useEffect, useState } from "react";
import { AddPhotos } from "./AddPhotos";
import { api, getMe, scans, setAdminTools, useHash, useMe } from "./api";
import { Gallery } from "./Gallery";
import { Batches } from "./Batches";
import { Batch } from "./Batch";
import { Capture } from "./Capture";
import { People, Person } from "./People";
import { EventPage, Events, PlacePage, Places } from "./Records";
import { AutoTags } from "./AutoTags";
import { Review } from "./Review";
import { UnknownFaces } from "./Unknown";
import { Changes } from "./Changes";
import { PhotoView } from "./PhotoView";
import { Album, Albums } from "./Albums";
import { Requests } from "./Sharing";
import { Tidy } from "./Tidy";
import { Home } from "./Home";
import { Admin, GearIcon, Hidden, Settings } from "./Settings";
import { Feed } from "./Feed";
import { Scroll } from "./Scroll";
import { FeedbackLink } from "./Feedback";
import { ThemeToggle } from "./Theme";
import { GalleryPage } from "./Galleries";
import { Layouts } from "./Layouts";
import { PlaceMap, Timeline } from "./Timeline";
import { Explore } from "./Explore";
import { YearPage } from "./Year";
import { Overnight, Scenes } from "./Overnight";
import { SamePrint } from "./SamePrint";
import { PetPage, PetsList } from "./Pets";
import { GedcomImport } from "./Family";
import { VoiceReview } from "./VoiceReview";
import { Wall } from "./Wall";
import { Connections } from "./Connections";
import { Lifelines } from "./Lifelines";
import { JoinRequest } from "./Join";
import { Activity, Bell } from "./Activity";
import { Leaderboard } from "./Leaderboard";
import { Tour } from "./Tour";
import { HOME_ICON } from "./HomeButton";

/** Simple line icons for the tab bar (24-unit grid, drawn with currentColor). */
const ICONS: Record<string, string> = {
  home: HOME_ICON,
  gallery: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  albums: "M5 3h12a2 2 0 0 1 2 2v16l-8-4-8 4V5a2 2 0 0 1 2-2z",
  batches: "M3 7l9-4 9 4-9 4zM3 12l9 4 9-4M3 17l9 4 9-4",
  people: "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21v-1a6 6 0 0 1 12 0v1M16 3.5a4 4 0 0 1 0 7.5M22 21v-1a6 6 0 0 0-4-5.6",
  review: "M9 11l3 3 8-8M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9",
};
const TABS: [string, string, string][] = [["home", "#/", "Home"], ["gallery", "#/photos", "Photos"], ["albums", "#/albums", "Albums"], ["batches", "#/batches", "Batches"], ["people", "#/wall", "People"], ["review", "#/review", "Review"]];

export function App() {
  const hash = useHash();

  const [path, query = ""] = hash.split("?");
  const m = path.match(/^#\/batches\/([^/]+)$/);
  const cap = path.match(/^#\/batches\/([^/]+)\/capture$/);
  const ph = path.match(/^#\/photo\/([^/]+)$/);
  const pe = path.match(/^#\/people\/([^/]+)$/);
  const pl = path.match(/^#\/places\/([^/]+)$/);
  const ev = path.match(/^#\/events\/([^/]+)$/);
  const al = path.match(/^#\/album\/([^/]+)$/);
  const aladd = path.match(/^#\/album\/([^/]+)\/add$/);
  const allay = path.match(/^#\/album\/([^/]+)\/layouts$/);
  const pt = path.match(/^#\/pets\/([^/]+)$/);
  const gal = path.match(/^#\/galleries\/([^/]+)$/);
  const yr = path.match(/^#\/year(?:\/(\d{4}))?$/);
  const feed = path.match(/^#\/feed\/(\w+)$/);
  const sec = path.startsWith("#/album") || path.startsWith("#/galleries") ? "albums" : path.startsWith("#/batches") ? "batches" : /^#\/(people|places|events|tidy|pets|family-tree|wall|connections|lifelines)/.test(path) ? "people" : path.startsWith("#/review") || path.startsWith("#/voice") ? "review" : /^#\/(photo|timeline|map|explore|year)/.test(path) ? "gallery" : "home";
  const cur = (s: string) => (sec === s ? "cur" : "");
  const me = useMe(); // Batches is a tab only for those who scan (#1); its pages still open from a link

  // faces still to name, for the badge on Review (refreshed when you change tabs)
  const [toName, setToName] = useState(0);
  useEffect(() => {
    api<{ to_name: number }>("GET", "/api/face-groups/count").then((r) => setToName(r.to_name)).catch(() => {});
  }, [sec]);

  // signed in through Access but not on the family list yet: say so, instead of an app that can't load anything
  const [outsider, setOutsider] = useState<string | null>(null);
  const [meFailed, setMeFailed] = useState(false); // /api/me didn't answer: Home falls back to the members' view
  useEffect(() => {
    getMe().catch((e) => { if (e.message === "not_a_member") setOutsider(typeof e.email === "string" ? e.email : ""); else setMeFailed(true); });
  }, []);
  if (outsider !== null) return <JoinRequest email={outsider} />;

  return (
    <>
      {me?.masked && ( // #22: admin tools are off on this device; one tap brings them back
        <div className="asmember" role="status">Viewing as a family member · <button className="linkish" onClick={() => setAdminTools(true)}>Show admin tools</button></div>
      )}
      <header>
        <h1><a className="wordmark" href="#/">Recollect</a></h1>
        <nav className="tabbar">
          {TABS.filter(([k]) => k !== "batches" || scans(me)).map(([k, href, label]) => (
            <a key={k} href={href} className={cur(k)} aria-current={sec === k ? "page" : undefined}>
              <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d={ICONS[k]} />
              </svg>
              <span>{label}</span>
              {k === "review" && toName > 0 && <span className="tbadge">{toName > 99 ? "99+" : toName}</span>}
            </a>
          ))}
        </nav>
        <FeedbackLink className="fbhead" />
        <Bell className="bellhead" cur={path === "#/activity"} />
        <ThemeToggle />
        <a className={"sethead" + (/^#\/(settings|admin|hidden)/.test(path) ? " cur" : "")} href="#/settings" aria-label="Settings" aria-current={path === "#/settings" ? "page" : undefined}>
          <GearIcon />
          <span>Settings</span>
        </a>
      </header>
      {path === "#/feed" ? (
        <Scroll key="feed" />
      ) : feed ? (
        <Feed key={hash} kind={feed[1]} batch={new URLSearchParams(query).get("batch")} />
      ) : ph ? (
        <PhotoView key={ph[1]} id={decodeURIComponent(ph[1])} review={query.includes("review=1")} />
      ) : pe ? (
        <Person key={pe[1]} id={decodeURIComponent(pe[1])} />
      ) : pl ? (
        <PlacePage key={pl[1]} id={decodeURIComponent(pl[1])} />
      ) : ev ? (
        <EventPage key={ev[1]} id={decodeURIComponent(ev[1])} />
      ) : pt ? (
        <PetPage key={pt[1]} id={decodeURIComponent(pt[1])} />
      ) : path === "#/connections" ? (
        <Connections query={query} />
      ) : path === "#/pets" ? (
        <PetsList />
      ) : path === "#/family-tree/import" ? (
        <GedcomImport />
      ) : path === "#/voice" ? (
        <VoiceReview key={query} batch={new URLSearchParams(query).get("batch") ?? undefined} />
      ) : path === "#/lifelines" ? (
        <Lifelines />
      ) : path === "#/wall" ? (
        <Wall />
      ) : path === "#/leaderboard" ? (
        <Leaderboard query={query} />
      ) : path === "#/activity" ? (
        <Activity />
      ) : path === "#/settings" ? (
        <Settings />
      ) : path === "#/hidden" ? (
        <Hidden />
      ) : path === "#/admin" ? (
        <Admin />
      ) : path.startsWith("#/tidy") ? (
        <Tidy />
      ) : path.startsWith("#/places") ? (
        <Places />
      ) : path.startsWith("#/events") ? (
        <Events />
      ) : path.startsWith("#/timeline") ? (
        <Timeline />
      ) : path.startsWith("#/map") ? (
        <PlaceMap />
      ) : path.startsWith("#/explore") ? (
        <Explore query={query} />
      ) : yr ? (
        <YearPage key={yr[1] ?? ""} year={yr[1] ? Number(yr[1]) : null} />
      ) : gal ? (
        <GalleryPage key={gal[1]} id={decodeURIComponent(gal[1])} />
      ) : allay ? (
        <Layouts key={allay[1]} albumId={decodeURIComponent(allay[1])} />
      ) : aladd ? (
        <AddPhotos key={aladd[1]} albumId={decodeURIComponent(aladd[1])} />
      ) : al ? (
        <Album key={al[1]} id={decodeURIComponent(al[1])} />
      ) : sec === "albums" ? (
        <Albums />
      ) : cap ? (
        <Capture key={cap[1]} id={decodeURIComponent(cap[1])} />
      ) : m ? (
        <Batch key={m[1]} id={decodeURIComponent(m[1])} />
      ) : sec === "batches" ? (
        <Batches />
      ) : sec === "people" ? (
        <People />
      ) : path.startsWith("#/review/changes") ? (
        <Changes />
      ) : path.startsWith("#/review/requests") ? (
        <Requests />
      ) : path.startsWith("#/review/unknown") ? (
        <UnknownFaces />
      ) : path.startsWith("#/review/auto") ? (
        <AutoTags />
      ) : path.startsWith("#/review/overnight") ? (
        <Overnight />
      ) : path.startsWith("#/review/scenes") ? (
        <Scenes />
      ) : path.startsWith("#/review/duplicates") ? (
        <SamePrint />
      ) : sec === "review" ? (
        <Review />
      ) : sec === "gallery" ? (
        <Gallery />
      ) : me?.role === "admin" ? (
        <Home />
      ) : me || meFailed ? ( // members (and admins with admin tools off) land on the scroll feed
        <Scroll key="home" home />
      ) : (
        <main className="page" />
      )}
      <Tour />
    </>
  );
}
