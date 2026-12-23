import { useEffect, useState } from "react";
import { AddPhotos } from "./AddPhotos";
import { useHash } from "./api";
import { Gallery } from "./Gallery";
import { Batches } from "./Batches";
import { Batch } from "./Batch";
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

export function App() {
  const [email, setEmail] = useState("");
  const hash = useHash();

  useEffect(() => {
    fetch("/api/me").then((r) => (r.ok ? r.json() : null)).then((m) => m && setEmail(m.email)).catch(() => {});
  }, []);

  const [path, query = ""] = hash.split("?");
  const m = path.match(/^#\/batches\/([^/]+)$/);
  const ph = path.match(/^#\/photo\/([^/]+)$/);
  const pe = path.match(/^#\/people\/([^/]+)$/);
  const pl = path.match(/^#\/places\/([^/]+)$/);
  const ev = path.match(/^#\/events\/([^/]+)$/);
  const al = path.match(/^#\/album\/([^/]+)$/);
  const aladd = path.match(/^#\/album\/([^/]+)\/add$/);
  const sec = path.startsWith("#/album") ? "albums" : path.startsWith("#/batches") ? "batches" : /^#\/(people|places|events|tidy)/.test(path) ? "people" : path.startsWith("#/review") ? "review" : "gallery";
  const cur = (s: string) => (sec === s ? "cur" : "");

  return (
    <>
      <header>
        <h1>Recollect</h1>
        <nav>
          <a href="#/" className={cur("gallery")}>Gallery</a>
          <a href="#/albums" className={cur("albums")}>Albums</a>
          <a href="#/batches" className={cur("batches")}>Batches</a>
          <a href="#/people" className={cur("people")}>People</a>
          <a href="#/review" className={cur("review")}>Review</a>
        </nav>
        <span className="who">{email}</span>
      </header>
      {ph ? (
        <PhotoView key={ph[1]} id={decodeURIComponent(ph[1])} review={query.includes("review=1")} />
      ) : pe ? (
        <Person key={pe[1]} id={decodeURIComponent(pe[1])} />
      ) : pl ? (
        <PlacePage key={pl[1]} id={decodeURIComponent(pl[1])} />
      ) : ev ? (
        <EventPage key={ev[1]} id={decodeURIComponent(ev[1])} />
      ) : path.startsWith("#/tidy") ? (
        <Tidy />
      ) : path.startsWith("#/places") ? (
        <Places />
      ) : path.startsWith("#/events") ? (
        <Events />
      ) : aladd ? (
        <AddPhotos key={aladd[1]} albumId={decodeURIComponent(aladd[1])} />
      ) : al ? (
        <Album key={al[1]} id={decodeURIComponent(al[1])} />
      ) : sec === "albums" ? (
        <Albums />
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
      ) : sec === "review" ? (
        <Review />
      ) : (
        <Gallery />
      )}
    </>
  );
}
