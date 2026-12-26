// XMP embedding for downloaded copies of originals. Never writes to R2.
export type XmpMeta = {
  caption: string | null;
  description: string | null;
  date_earliest: string | null; // "YYYY", "YYYY-MM" or "YYYY-MM-DD"
  date_latest: string | null;
  place: { name?: string | null; address?: string | null; city?: string | null; state?: string | null; country?: string | null } | null;
  people: string[];
  keywords: string[];
  provenance: { photo_id: string; batch: string | null; scanned_at: number | null; source_name: string | null; exported_at: number };
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
// Timestamps may be epoch seconds or milliseconds.
const iso = (t: number) => new Date(t < 1e11 ? t * 1000 : t).toISOString();
const alt = (tag: string, v: string) => `<${tag}><rdf:Alt><rdf:li xml:lang="x-default">${esc(v)}</rdf:li></rdf:Alt></${tag}>`;
const bag = (tag: string, vs: string[]) => `<${tag}><rdf:Bag>${vs.map((v) => `<rdf:li>${esc(v)}</rdf:li>`).join("")}</rdf:Bag></${tag}>`;
const el = (tag: string, v: string | null | undefined) => (v ? `<${tag}>${esc(v)}</${tag}>` : "");

export function buildXmp(m: XmpMeta): string {
  const p = m.place, pr = m.provenance;
  const e = m.date_earliest || null, l = m.date_latest || null;
  const date = e || l;
  const range = e && l && e !== l;
  const scan = [pr.scanned_at ? `Scanned ${iso(pr.scanned_at).slice(0, 10)}` : "", pr.source_name ? `from ${pr.source_name}` : ""].filter(Boolean).join(" ");
  const desc = m.description || m.caption;
  const props = [
    m.caption ? alt("dc:title", m.caption) + el("photoshop:Headline", m.caption) : "",
    desc ? alt("dc:description", desc) : "",
    el("photoshop:DateCreated", date),
    el("xmp:CreateDate", date),
    range ? el("dc:coverage", `between ${e} and ${l}`) : "",
    el("Iptc4xmpCore:Location", p?.name || p?.address),
    el("photoshop:City", p?.city),
    el("photoshop:State", p?.state),
    el("photoshop:Country", p?.country),
    m.people.length ? bag("Iptc4xmpExt:PersonInImage", m.people) : "",
    m.keywords.length ? bag("dc:subject", m.keywords) : "",
    el("dc:source", `Recollect photo ${pr.photo_id}`),
    el("photoshop:Source", pr.batch),
    el("photoshop:Credit", "Family photo archive (Recollect)"),
    el("photoshop:Instructions", scan),
    el("xmp:MetadataDate", iso(pr.exported_at)),
    el("xmpMM:DocumentID", `recollect:${pr.photo_id}`),
  ].join("");
  const ns = 'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" xmlns:Iptc4xmpCore="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"';
  return `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" ${ns}>${props}</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
}

const enc = new TextEncoder();
const ascii = (b: Uint8Array, at: number, s: string) => s.length + at <= b.length && [...s].every((c, i) => b[at + i] === c.charCodeAt(0));
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

/** Where the JPEG's header segments (APPn, COM) end; they must all lie inside `head`. */
export function jpegInsertPoint(head: Uint8Array): number | null {
  if (head.length < 2 || head[0] !== 0xff || head[1] !== 0xd8) return null;
  let pos = 2;
  while (pos + 4 <= head.length) {
    if (head[pos] !== 0xff) return null;
    if (head[pos + 1] === 0xff) { pos++; continue; } // fill byte
    const marker = head[pos + 1], len = (head[pos + 2] << 8) | head[pos + 3];
    if (len < 2) return null;
    if (!((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe)) return pos;
    if (pos + 2 + len > head.length) return null;
    pos += 2 + len;
  }
  return pos === head.length ? pos : null;
}

/** The Orientation value of an Exif APP1 segment (from its FF E1), or null. */
export function exifOrientation(seg: Uint8Array): number | null {
  const t = seg.subarray(10); // TIFF header after FF E1, length, "Exif\0\0"
  if (t.length < 8) return null;
  const le = t[0] === 0x49 && t[1] === 0x49;
  if (!le && !(t[0] === 0x4d && t[1] === 0x4d)) return null;
  const dv = new DataView(t.buffer, t.byteOffset, t.length);
  const u16 = (o: number) => dv.getUint16(o, le), ifd = dv.getUint32(4, le);
  if (ifd + 2 > t.length) return null;
  for (let i = 0, n = u16(ifd); i < n && ifd + 2 + 12 * (i + 1) <= t.length; i++) {
    const e = ifd + 2 + 12 * i;
    if (u16(e) === 0x0112 && u16(e + 2) === 3) { const v = u16(e + 8); return v >= 1 && v <= 8 ? v : null; }
  }
  return null;
}

/** UTF-8 bytes of s, cut to at most max bytes without splitting a character. */
function clip(s: string, max: number): Uint8Array {
  const b = enc.encode(s);
  let n = Math.min(b.length, max);
  while (n < b.length && n > 0 && (b[n] & 0xc0) === 0x80) n--;
  return b.subarray(0, n);
}

/** The photo's date as [YYYY, MM, DD], a partial date padded with 01; null when undated. Same date the XMP carries. */
function ymd(m: XmpMeta): [string, string, string] | null {
  const d = /^(\d{4})(?:-(\d\d)(?:-(\d\d))?)?/.exec(m.date_earliest || m.date_latest || "");
  return d ? [d[1], d[2] ?? "01", d[3] ?? "01"] : null;
}
const textOf = (m: XmpMeta) => m.description || m.caption; // as XMP's dc:description

/** One TIFF IFD at offset `at`: big-endian entries [tag, type, value bytes], values over 4 bytes placed after it. */
function tiffIfd(ents: [number, number, Uint8Array][], at: number): Uint8Array {
  const head = new Uint8Array(2 + 12 * ents.length + 4), dv = new DataView(head.buffer), tail: Uint8Array[] = [];
  let extra = at + head.length;
  dv.setUint16(0, ents.length);
  ents.forEach(([tag, type, v], i) => {
    const e = 2 + 12 * i;
    dv.setUint16(e, tag); dv.setUint16(e + 2, type); dv.setUint32(e + 4, v.length / (type === 3 ? 2 : type === 4 ? 4 : 1));
    if (v.length <= 4) head.set(v, e + 8);
    else { dv.setUint32(e + 8, extra); const p = v.length % 2 ? cat(v, new Uint8Array(1)) : v; tail.push(p); extra += p.length; }
  });
  return cat(head, ...tail);
}

/**
 * A fresh Exif APP1 for a copy: ImageDescription (description, else caption), DateTime and DateTimeOriginal/Digitized (the photo's
 * date at noon), Orientation kept from the original. Nothing else, so no GPS or scan date. Null when it would be empty.
 */
export function exifSegment(m: XmpMeta, orientation: number | null): Uint8Array | null {
  const cap = textOf(m), d = ymd(m);
  const z = (b: Uint8Array) => cat(b, new Uint8Array(1));
  const when = d ? z(enc.encode(`${d.join(":")} 12:00:00`)) : null;
  const ifd0 = (sub: number) => [
    ...(cap ? [[0x010e, 2, z(clip(cap, 2000))]] : []),
    ...(orientation ? [[0x0112, 3, new Uint8Array([orientation >> 8, orientation & 0xff])]] : []),
    ...(when ? [[0x0132, 2, when], [0x8769, 4, new Uint8Array([sub >>> 24, (sub >> 16) & 255, (sub >> 8) & 255, sub & 255])]] : []),
  ] as [number, number, Uint8Array][];
  if (!ifd0(0).length) return null;
  const sub = 8 + tiffIfd(ifd0(0), 8).length;
  const tiff = cat(new Uint8Array([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8]), tiffIfd(ifd0(sub), 8),
    when ? tiffIfd([[0x9000, 7, enc.encode("0232")], [0x9003, 2, when], [0x9004, 2, when]], sub) : new Uint8Array(0));
  const len = 2 + 6 + tiff.length;
  return cat(new Uint8Array([0xff, 0xe1, len >> 8, len & 0xff]), enc.encode("Exif\0\0"), tiff);
}

/** A Photoshop APP13 with IPTC: UTF-8 marker, Caption-Abstract (as ImageDescription) and Date Created. Null with neither. */
export function iptcSegment(m: XmpMeta): Uint8Array | null {
  const cap = textOf(m), d = ymd(m);
  if (!cap && !d) return null;
  const ds = (rec: number, id: number, v: Uint8Array) => cat(new Uint8Array([0x1c, rec, id, v.length >> 8, v.length & 0xff]), v);
  const iptc = cat(ds(1, 90, new Uint8Array([0x1b, 0x25, 0x47])), ds(2, 0, new Uint8Array([0, 4])),
    d ? ds(2, 55, enc.encode(d.join(""))) : new Uint8Array(0), cap ? ds(2, 120, clip(cap, 2000)) : new Uint8Array(0));
  const n = iptc.length, body = cat(enc.encode("Photoshop 3.0\x008BIM"), new Uint8Array([4, 4, 0, 0, n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]),
    iptc, new Uint8Array(n % 2));
  const len = 2 + body.length;
  return cat(new Uint8Array([0xff, 0xed, len >> 8, len & 0xff]), body);
}

/**
 * head[0..pt] rebuilt for a copy: APP0 first, then our Exif, XMP and IPTC, then the other header segments (ICC, COM...).
 * Every original APP1 (Exif with camera GPS and scan date, XMP, anything else) and Photoshop IPTC is dropped; only
 * Orientation carries over. Fill bytes between segments are dropped too.
 */
function jpegHead(head: Uint8Array, pt: number, m: XmpMeta, xmp: Uint8Array): Uint8Array {
  const app0: Uint8Array[] = [], keep: Uint8Array[] = [];
  let orientation: number | null = null;
  for (let pos = 2; ; ) {
    while (pos < pt && head[pos + 1] === 0xff) pos++; // fill bytes
    if (pos >= pt) break;
    const marker = head[pos + 1], len = (head[pos + 2] << 8) | head[pos + 3], seg = head.subarray(pos, pos + 2 + len);
    if (marker === 0xe1) { if (ascii(head, pos + 4, "Exif\0")) orientation ??= exifOrientation(seg); } // ours replace them
    else if (marker === 0xed && ascii(head, pos + 4, "Photoshop 3.0\0")) { /* ours replaces it */ }
    else (marker === 0xe0 ? app0 : keep).push(seg);
    pos += 2 + len;
  }
  const none = new Uint8Array(0);
  return cat(head.subarray(0, 2), ...app0, exifSegment(m, orientation) ?? none, xmp, iptcSegment(m) ?? none, ...keep);
}

const JPEG_NS = enc.encode("http://ns.adobe.com/xap/1.0/\0");
export function jpegXmpSegment(xmp: string): Uint8Array {
  const body = enc.encode(xmp), payload = 2 + JPEG_NS.length + body.length;
  if (payload > 65533) throw new Error("XMP too large for a JPEG APP1 segment");
  return cat(new Uint8Array([0xff, 0xe1, payload >> 8, payload & 0xff]), JPEG_NS, body);
}

export function pngInsertPoint(head: Uint8Array): number | null {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (head.length < 33 || !sig.every((v, i) => head[i] === v)) return null;
  const len = new DataView(head.buffer, head.byteOffset).getUint32(8);
  return len === 13 && ascii(head, 12, "IHDR") ? 33 : null;
}

let table: Uint32Array | undefined;
export function crc32(b: Uint8Array): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (const v of b) c = table[(c ^ v) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function pngXmpChunk(xmp: string): Uint8Array {
  const data = cat(enc.encode("XML:com.adobe.xmp"), new Uint8Array(5), enc.encode(xmp)); // \0 flag method \0 \0
  const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(enc.encode("iTXt"), 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

export async function withXmp(bucket: R2Bucket, key: string, ext: string, meta: XmpMeta): Promise<{ body: ReadableStream; size: number } | null> {
  const e = ext.toLowerCase();
  if (e !== "jpg" && e !== "png") return null;
  // room for every JPEG header segment (Exif, ICC, XMP, IPTC: each at most 64 KiB) so all are rewritten
  const headObj = await bucket.get(key, { range: { offset: 0, length: 262144 } });
  if (!headObj) return null;
  const head = new Uint8Array(await headObj.arrayBuffer());
  const pt = e === "jpg" ? jpegInsertPoint(head) : pngInsertPoint(head);
  if (pt === null || pt > headObj.size) return null;
  let insert: Uint8Array;
  const xmp = buildXmp(meta);
  try { insert = e === "jpg" ? jpegXmpSegment(xmp) : pngXmpChunk(xmp); } catch { return null; } // too big for one segment: plain original
  // a JPEG copy gets fresh Exif and IPTC, so the camera's GPS never leaves with it (the original in R2 is unchanged)
  const prefix = e === "jpg" ? jpegHead(head, pt, meta, insert) : cat(head.subarray(0, pt), insert);
  let rest: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const body = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (!rest) {
        ctl.enqueue(prefix);
        if (pt >= headObj.size) return ctl.close();
        const r = await bucket.get(key, { range: { offset: pt } });
        if (!r) return ctl.error(new Error("object vanished"));
        rest = r.body.getReader();
        return;
      }
      const { done, value } = await rest.read();
      if (done) ctl.close(); else ctl.enqueue(value);
    },
    cancel: () => rest?.cancel(),
  });
  return { size: headObj.size - pt + prefix.length, body };
}
