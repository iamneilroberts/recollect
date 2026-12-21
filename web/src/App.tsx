import { useEffect, useState } from "react";
import { useHash } from "./api";
import { Gallery } from "./Gallery";
import { Batches } from "./Batches";
import { Batch } from "./Batch";

export function App() {
  const [email, setEmail] = useState("");
  const hash = useHash();

  useEffect(() => {
    fetch("/api/me").then((r) => (r.ok ? r.json() : null)).then((m) => m && setEmail(m.email)).catch(() => {});
  }, []);

  const m = hash.match(/^#\/batches\/([^/]+)$/);
  const inBatches = hash.startsWith("#/batches");

  return (
    <>
      <header>
        <h1>Recollect</h1>
        <nav>
          <a href="#/" className={inBatches ? "" : "cur"}>Gallery</a>
          <a href="#/batches" className={inBatches ? "cur" : ""}>Batches</a>
        </nav>
        <span className="who">{email}</span>
      </header>
      {m ? <Batch key={m[1]} id={decodeURIComponent(m[1])} /> : inBatches ? <Batches /> : <Gallery />}
    </>
  );
}
