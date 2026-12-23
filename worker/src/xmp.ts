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

export function jpegInsertPoint(head: Uint8Array): number | null {
  if (head.length < 2 || head[0] !== 0xff || head[1] !== 0xd8) return null;
  let pos = 2;
  while (pos + 4 <= head.length) {
    if (head[pos] !== 0xff) return null;
    const marker = head[pos + 1], len = (head[pos + 2] << 8) | head[pos + 3];
    if (len < 2) return null;
    const skip = marker === 0xe0 || (marker === 0xe1 && ascii(head, pos + 4, "Exif\0\0"));
    if (!skip) return pos;
    if (pos + 2 + len > head.length) return null;
    pos += 2 + len;
  }
  return pos === head.length ? pos : null;
}

/**
 * A JPEG's Exif APP1 segment (from its FF E1), or null when it holds no GPS position. With GPS, the replacement keeps
 * only the turn flag (Orientation), so a copy that leaves the vault never says where a photo was taken (lane K review).
 */
export function exifWithoutGps(seg: Uint8Array): Uint8Array | null {
  const t = seg.subarray(10); // TIFF header after FF E1, length, "Exif\0\0"
  if (t.length < 8) return null;
  const le = t[0] === 0x49 && t[1] === 0x49;
  if (!le && !(t[0] === 0x4d && t[1] === 0x4d)) return null;
  const dv = new DataView(t.buffer, t.byteOffset, t.length);
  const u16 = (o: number) => dv.getUint16(o, le), u32 = (o: number) => dv.getUint32(o, le);
  const ifd = u32(4);
  if (ifd + 2 > t.length) return exifShell(null); // unreadable: assume the worst
  const n = u16(ifd);
  let gps = false, orientation: number | null = null;
  for (let i = 0; i < n && ifd + 2 + 12 * (i + 1) <= t.length; i++) {
    const e = ifd + 2 + 12 * i, tag = u16(e);
    if (tag === 0x8825) gps = true;
    if (tag === 0x0112 && u16(e + 2) === 3) orientation = u16(e + 8);
  }
  if (ifd + 2 + 12 * n > t.length) return exifShell(orientation); // entries run past the segment: assume the worst
  return gps ? exifShell(orientation) : null;
}

/** An Exif APP1 with one entry, Orientation, or none. Big-endian TIFF. */
function exifShell(orientation: number | null): Uint8Array {
  const entries = orientation ? 1 : 0;
  const tiff = new Uint8Array(8 + 2 + 12 * entries + 4), dv = new DataView(tiff.buffer);
  tiff.set([0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8]);
  dv.setUint16(8, entries);
  if (orientation) { dv.setUint16(10, 0x0112); dv.setUint16(12, 3); dv.setUint32(14, 1); dv.setUint16(18, orientation); }
  const len = 2 + 6 + tiff.length;
  return cat(new Uint8Array([0xff, 0xe1, len >> 8, len & 0xff]), enc.encode("Exif\0\0"), tiff);
}

/** head[0..pt] with any GPS-bearing Exif APP1 replaced (see exifWithoutGps). */
function jpegHeadWithoutGps(head: Uint8Array, pt: number): Uint8Array {
  const parts: Uint8Array[] = [head.subarray(0, 2)];
  let pos = 2;
  while (pos < pt) {
    const len = (head[pos + 2] << 8) | head[pos + 3], seg = head.subarray(pos, pos + 2 + len);
    parts.push(head[pos + 1] === 0xe1 && ascii(head, pos + 4, "Exif\0\0") ? exifWithoutGps(seg) ?? seg : seg);
    pos += 2 + len;
  }
  return cat(...parts);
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

export async function withXmp(bucket: R2Bucket, key: string, ext: string, xmp: string): Promise<{ body: ReadableStream; size: number } | null> {
  const e = ext.toLowerCase();
  if (e !== "jpg" && e !== "png") return null;
  const headObj = await bucket.get(key, { range: { offset: 0, length: 65536 } });
  if (!headObj) return null;
  const head = new Uint8Array(await headObj.arrayBuffer());
  const pt = e === "jpg" ? jpegInsertPoint(head) : pngInsertPoint(head);
  if (pt === null || pt > headObj.size) return null;
  let insert: Uint8Array;
  try { insert = e === "jpg" ? jpegXmpSegment(xmp) : pngXmpChunk(xmp); } catch { return null; } // too big for one segment: plain original
  // a JPEG's camera GPS never leaves with the copy (the original in R2 is unchanged)
  const prefix = cat(e === "jpg" ? jpegHeadWithoutGps(head, pt) : head.subarray(0, pt), insert);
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
