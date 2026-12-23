import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { jpegPagesToPdf } from "./pdf";

type Photo = { id: string; rotation: number; copies_v: number; caption: string | null; date_label: string | null };
type Exp = { title: string; photos: Photo[]; blocked: number; pending: number };
/** createImageBitmap, or an <img> where the browser can't (e.g. an SVG in the dev mock). */
async function decode(blob: Blob): Promise<ImageBitmap | HTMLImageElement> {
  try { return await createImageBitmap(blob); } catch {
    const img = new Image();
    img.src = URL.createObjectURL(blob);
    await img.decode();
    return img;
  }
}
type Item = { p: Photo; img: ImageBitmap | HTMLImageElement; w: number; h: number }; // w,h = upright size
type Kind = "collage" | "contact" | "single";

const PW = 1275, PH = 1650, M = 75, INK = "#222", PAPER = "#fff", MAX_COLLAGE = 60;

const KINDS: { k: Kind; label: string }[] = [
  { k: "collage", label: "Collage" },
  { k: "contact", label: "Contact sheet" },
  { k: "single", label: "One per page" },
];

function pagesFor(kind: Kind, n: number) {
  return kind === "collage" ? 1 : kind === "contact" ? Math.ceil(n / 20) : n;
}

function drawUpright(ctx: CanvasRenderingContext2D, it: Item, x: number, y: number, w: number, h: number) {
  const s = Math.min(w / it.w, h / it.h);
  const dw = it.w * s, dh = it.h * s;
  ctx.save();
  ctx.translate(x + w / 2, y + h / 2);
  ctx.rotate(((it.p.rotation % 360) * Math.PI) / 180);
  const swap = it.p.rotation % 180 !== 0;
  const iw = swap ? dh : dw, ih = swap ? dw : dh;
  ctx.drawImage(it.img, -iw / 2, -ih / 2, iw, ih);
  ctx.restore();
}

function text(ctx: CanvasRenderingContext2D, s: string, x: number, y: number, maxW: number, size: number, align: CanvasTextAlign = "center") {
  ctx.font = `${size}px sans-serif`;
  ctx.textAlign = align;
  ctx.fillStyle = INK;
  while (s.length > 1 && ctx.measureText(s).width > maxW) s = s.slice(0, -2) + "…";
  ctx.fillText(s, x, y);
}

function paper(w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, w, h);
  ctx.textBaseline = "alphabetic";
  return { c, ctx };
}

function render(kind: Kind, items: Item[], page: number, title: string, total: number): HTMLCanvasElement {
  if (kind === "collage") {
    const list = items.slice(0, MAX_COLLAGE), W = 1200, gap = 8, target = 260;
    const rows: Item[][] = [];
    let cur: Item[] = [], sum = 0;
    for (const it of list) {
      cur.push(it);
      sum += it.w / it.h;
      if (sum * target >= W - gap * (cur.length - 1)) { rows.push(cur); cur = []; sum = 0; }
    }
    if (cur.length) rows.push(cur);
    const heights = rows.map((r, i) => {
      const s = r.reduce((a, it) => a + it.w / it.h, 0);
      const fit = (W - gap * (r.length - 1)) / s;
      return i === rows.length - 1 ? Math.min(fit, target) : fit;
    });
    const H = Math.max(gap, heights.reduce((a, h) => a + h + gap, gap));
    const { c, ctx } = paper(W, Math.round(H));
    let y = gap;
    rows.forEach((r, i) => {
      let x = gap;
      for (const it of r) {
        const w = (it.w / it.h) * heights[i];
        drawUpright(ctx, it, x, y, w, heights[i]);
        x += w + gap;
      }
      y += heights[i] + gap;
    });
    return c;
  }
  const { c, ctx } = paper(PW, PH);
  if (kind === "contact") {
    const cw = (PW - 2 * M) / 4, ch = (PH - 2 * M - 50) / 5;
    items.slice(page * 20, page * 20 + 20).forEach((it, i) => {
      const x = M + (i % 4) * cw, y = M + Math.floor(i / 4) * ch;
      drawUpright(ctx, it, x + 8, y + 8, cw - 16, ch - 52);
      text(ctx, it.p.caption || it.p.date_label || "", x + cw / 2, y + ch - 14, cw - 16, 18);
    });
    text(ctx, title, M, PH - M + 10, PW / 2, 22, "left");
    text(ctx, `Page ${page + 1} of ${total}`, PW - M, PH - M + 10, PW / 2, 22, "right");
  } else {
    const it = items[page];
    drawUpright(ctx, it, M, M, PW - 2 * M, PH - 2 * M - 130);
    const y = PH - M - 90;
    if (it.p.caption) text(ctx, it.p.caption, PW / 2, y, PW - 2 * M, 34);
    if (it.p.date_label) text(ctx, it.p.date_label, PW / 2, y + 48, PW - 2 * M, 28);
  }
  return c;
}

const toBlob = (c: HTMLCanvasElement, type: string, q?: number) => new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("Could not make the file"))), type, q));

function save(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

export function Layouts({ albumId }: { albumId: string }) {
  const [exp, setExp] = useState<Exp | null>(null);
  const [items, setItems] = useState<Item[] | null>(null);
  const [failed, setFailed] = useState(0);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [kind, setKind] = useState<Kind>("collage");
  const [busy, setBusy] = useState(false);
  const holder = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        const e = await api<Exp>("POST", "/api/exports", { album_id: albumId });
        if (dead) return;
        setExp(e);
        const got: Item[] = [];
        let bad = 0;
        for (let i = 0; i < e.photos.length; i++) {
          setProgress(`Loading ${i + 1} of ${e.photos.length}…`);
          const p = e.photos[i];
          try {
            const r = await fetch(`/img/export/${encodeURIComponent(p.id)}?v=${p.copies_v}`);
            if (!r.ok) throw new Error();
            const img = await decode(await r.blob());
            const swap = p.rotation % 180 !== 0;
            got.push({ p, img, w: swap ? img.height : img.width, h: swap ? img.width : img.height });
          } catch { bad++; }
          if (dead) return;
        }
        setItems(got);
        setFailed(bad);
        setProgress("");
      } catch (err) {
        if (!dead) setError(`Could not get the photos (${(err as Error).message})`);
      }
    })();
    return () => { dead = true; };
  }, [albumId]);

  const total = items ? pagesFor(kind, items.length) : 0;

  useEffect(() => {
    if (!items || !exp || !items.length || !holder.current) return;
    const c = render(kind, items, 0, exp.title, total);
    c.style.width = "100%";
    c.style.height = "auto";
    c.style.display = "block";
    holder.current.replaceChildren(c);
  }, [items, kind, exp, total]);

  const base = (exp?.title || "album").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "album";

  async function download(as: "pdf" | "image") {
    if (!items || !exp) return;
    setBusy(true);
    setError("");
    try {
      if (as === "image") {
        save(await toBlob(render(kind, items, 0, exp.title, total), "image/png"), `${base}-${kind}.png`);
      } else {
        const pages = [];
        for (let i = 0; i < total; i++) {
          const c = render(kind, items, i, exp.title, total);
          pages.push({ jpeg: new Uint8Array(await (await toBlob(c, "image/jpeg", 0.9)).arrayBuffer()), width: c.width, height: c.height });
          setProgress(`Making page ${i + 1} of ${total}…`);
        }
        const wide = pages[0].width > pages[0].height;
        save(jpegPagesToPdf(pages, wide ? 792 : 612, wide ? 612 : 792), `${base}-${kind}.pdf`);
        setProgress("");
      }
    } catch (err) {
      setError(`Could not make the file (${(err as Error).message})`);
    }
    setBusy(false);
  }

  const n = (k: number) => `${k} photo${k === 1 ? " is" : "s are"}`;
  return (
    <main className="page">
      <a href={`#/album/${encodeURIComponent(albumId)}`}>← Back to album</a>
      <h2>Print and collage</h2>
      {exp && <p className="hint">{exp.title}</p>}
      {error && <p className="error">{error}</p>}
      {exp && exp.blocked > 0 && <p className="note">{n(exp.blocked)} left out because someone in them doesn't allow them to leave the family archive.</p>}
      {exp && exp.pending > 0 && <p className="note">{n(exp.pending)} waiting for someone's OK. We've asked them; make this again once they say yes.</p>}
      {failed > 0 && <p className="note">{failed} photo{failed === 1 ? "" : "s"} couldn't load and {failed === 1 ? "was" : "were"} left out.</p>}
      {progress && <p className="hint">{progress}</p>}
      {exp && exp.photos.length === 0 && <p className="empty">None of the photos in this album can be printed or shared right now.</p>}
      {items && items.length > 0 && (
        <>
          <div className="row">
            {KINDS.map(({ k, label }) => (
              <button key={k} className={`big${kind === k ? " primary" : ""}`} aria-pressed={kind === k} onClick={() => setKind(k)}>{label}</button>
            ))}
          </div>
          {kind === "collage" && items.length > MAX_COLLAGE && <p className="note">A collage holds {MAX_COLLAGE} photos, so it uses the first {MAX_COLLAGE}.</p>}
          <div className="card" ref={holder} style={{ padding: 0, overflow: "hidden" }} />
          {kind !== "collage" && <p className="hint">Showing page 1 of {total}.</p>}
          <div className="row">
            <button className="big primary" disabled={busy} onClick={() => download("pdf")}>Download PDF</button>
            {kind !== "single" && <button className="big" disabled={busy} onClick={() => download("image")}>Download image</button>}
          </div>
        </>
      )}
    </main>
  );
}
