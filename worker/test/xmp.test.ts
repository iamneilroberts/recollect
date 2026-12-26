import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { buildXmp, crc32, jpegInsertPoint, pngXmpChunk, withXmp, type XmpMeta } from "../src/xmp";

const E = env as any;
const meta = (o: Partial<XmpMeta> = {}): XmpMeta => ({
  caption: null, description: null, date_earliest: null, date_latest: null, place: null, people: [], keywords: [],
  provenance: { photo_id: "p1", batch: null, scanned_at: null, source_name: null, exported_at: 1_700_000_000_000 }, ...o,
});
const bytes = (...a: number[]) => new Uint8Array(a);
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
const txt = (s: string) => new TextEncoder().encode(s);
const readAll = async (s: ReadableStream) => new Uint8Array(await new Response(s).arrayBuffer());
const u32 = (n: number) => bytes(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const chunk = (type: string, data: Uint8Array) => cat(u32(data.length), txt(type), data, u32(crc32(cat(txt(type), data))));

describe("xmp", () => {
  it("escapes text, maps fields, omits empties, never emits GPS", () => {
    const x = buildXmp(meta({
      caption: `<script>&"'`, people: ["Ann", "Bo & Cy"], keywords: ["beach"],
      place: { city: "Reno", state: "NV", country: "USA", name: "" },
      date_earliest: "1980", date_latest: "1982",
    }));
    expect(x).toContain("&lt;script&gt;&amp;&quot;&apos;");
    expect(x).not.toContain("<script>");
    expect(x).toMatch(/PersonInImage><rdf:Bag><rdf:li>Ann<\/rdf:li><rdf:li>Bo &amp; Cy/);
    expect(x).toContain("<dc:subject>");
    expect(x).toContain("<photoshop:City>Reno</photoshop:City>");
    expect(x).toContain("<photoshop:State>NV</photoshop:State>");
    expect(x).toContain("<photoshop:Country>USA</photoshop:Country>");
    expect(x).toContain("between 1980 and 1982");
    expect(x).not.toMatch(/GPS/i);
    expect(x).not.toContain("Iptc4xmpCore:Location>"); // empty place name omitted
    expect(x).not.toContain("photoshop:Source>");
  });

  it("JPEG: splices the segment after JFIF, streams the rest, leaves R2 untouched", async () => {
    const app0 = bytes(0xff, 0xe0, 0, 6, 1, 2, 3, 4);
    const exif = cat(bytes(0xff, 0xe1, 0, 10), txt("Exif\0\0"), bytes(9, 9));
    const rest = cat(bytes(0xff, 0xdb, 0, 4, 7, 7), new Uint8Array(200_000).fill(5), bytes(0xff, 0xd9));
    const orig = cat(bytes(0xff, 0xd8), app0, exif, rest);
    expect(jpegInsertPoint(orig.subarray(0, 65536))).toBe(2 + app0.length + exif.length);
    await E.BUCKET.put("test/xmp.jpg", orig);
    const r = (await withXmp(E.BUCKET, "test/xmp.jpg", "jpg", meta()))!;
    const out = await readAll(r.body);
    const seg = out.subarray(2 + app0.length, out.length - rest.length);
    expect(seg.subarray(0, 2)).toEqual(bytes(0xff, 0xe1));
    expect(new TextDecoder().decode(seg)).toContain("http://ns.adobe.com/xap/1.0/\0<?xpacket");
    // nothing to say: the unreadable Exif is dropped and no Exif or IPTC is added
    expect(cat(out.subarray(0, 2 + app0.length), out.subarray(out.length - rest.length))).toEqual(cat(bytes(0xff, 0xd8), app0, rest));
    expect(r.size).toBe(out.length);
    expect(new Uint8Array(await (await E.BUCKET.get("test/xmp.jpg")).arrayBuffer())).toEqual(orig);
  });

  it("PNG: iTXt right after IHDR with a valid CRC", async () => {
    expect(crc32(txt("IEND"))).toBe(0xae426082);
    const sig = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    const ihdr = chunk("IHDR", new Uint8Array(13));
    const orig = cat(sig, ihdr, chunk("IDAT", new Uint8Array(100).fill(3)), chunk("IEND", new Uint8Array(0)));
    await E.BUCKET.put("test/xmp.png", orig);
    const r = (await withXmp(E.BUCKET, "test/xmp.png", "png", meta()))!;
    const out = await readAll(r.body);
    const ins = pngXmpChunk(buildXmp(meta()));
    expect(r.size).toBe(orig.length + ins.length);
    expect(out.subarray(33, 33 + ins.length)).toEqual(ins);
    expect(new TextDecoder().decode(ins.subarray(4, 8))).toBe("iTXt");
    const dv = new DataView(ins.buffer, ins.byteOffset);
    expect(dv.getUint32(ins.length - 4)).toBe(crc32(ins.subarray(4, ins.length - 4)));
    expect(cat(out.subarray(0, 33), out.subarray(33 + ins.length))).toEqual(orig);
  });

  it("returns null for tif and for non-JPEG bytes", async () => {
    await E.BUCKET.put("test/xmp.tif", txt("II*\0 whatever"));
    expect(await withXmp(E.BUCKET, "test/xmp.tif", "tif", meta())).toBeNull();
    expect(await withXmp(E.BUCKET, "test/xmp.tif", "jpg", meta())).toBeNull();
    expect(await withXmp(E.BUCKET, "test/missing.jpg", "jpg", meta())).toBeNull();
  });
});

// ---- #22: caption and date as Exif and IPTC, for Apple Photos and Google Photos ----

/** A scanner's Exif: little-endian, Orientation 6, Make, DateTime and DateTimeOriginal = the scan date. */
function scannerExif(): Uint8Array {
  const t = new Uint8Array(120), dv = new DataView(t.buffer), scan = txt("2024:03:01 10:00:00\0");
  t.set([0x49, 0x49, 0x2a, 0]); dv.setUint32(4, 8, true); dv.setUint16(8, 4, true);
  const ent = (at: number, tag: number, type: number, count: number, v: number) => {
    dv.setUint16(at, tag, true); dv.setUint16(at + 2, type, true); dv.setUint32(at + 4, count, true);
    if (type === 3) dv.setUint16(at + 8, v, true); else dv.setUint32(at + 8, v, true);
  };
  ent(10, 0x010f, 2, 4, 0x006e6153); // Make "San\0" inline
  ent(22, 0x0112, 3, 1, 6);
  ent(34, 0x0132, 2, 20, 62);
  ent(46, 0x8769, 4, 1, 82); // sub IFD at 82
  t.set(scan, 62);
  dv.setUint16(82, 1, true); ent(84, 0x9003, 2, 20, 100); t.set(scan, 100);
  const len = 2 + 6 + t.length;
  return cat(bytes(0xff, 0xe1, len >> 8, len & 0xff), txt("Exif\0\0"), t);
}
const seg = (marker: number, body: Uint8Array) => cat(bytes(0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255), body);
const oldXmp = () => seg(0xe1, txt("http://ns.adobe.com/xap/1.0/\0<x:xmpmeta><xmp:CreateDate>2024-03-01</xmp:CreateDate></x:xmpmeta>"));
const oldIptc = () => {
  const d = cat(bytes(0x1c, 2, 55, 0, 8), txt("20240301"));
  return seg(0xed, cat(txt("Photoshop 3.0\x008BIM"), bytes(4, 4, 0, 0, 0, 0, 0, d.length), d));
};
const icc = () => seg(0xe2, txt("ICC_PROFILE\0\x01\x01 a color profile"));

/** Header segments up to SOS, and where SOS starts. */
function segments(b: Uint8Array) {
  const out: { marker: number; body: Uint8Array }[] = [];
  let pos = 2;
  while (b[pos + 1] !== 0xda) {
    const len = (b[pos + 2] << 8) | b[pos + 3];
    out.push({ marker: b[pos + 1], body: b.subarray(pos + 4, pos + 2 + len) });
    pos += 2 + len;
  }
  return { segs: out, sos: pos };
}
const starts = (b: Uint8Array, s: string) => new TextDecoder("latin1").decode(b.subarray(0, s.length)) === s;
/** Every tag in IFD0 and the Exif sub IFD: ASCII as a string (UTF-8, NUL dropped), SHORT as a number. */
function exifTags(body: Uint8Array): Map<number, string | number> {
  const t = body.subarray(6), le = t[0] === 0x49, dv = new DataView(t.buffer, t.byteOffset, t.length), tags = new Map<number, string | number>();
  const walk = (ifd: number) => {
    for (let i = 0, n = dv.getUint16(ifd, le); i < n; i++) {
      const e = ifd + 2 + 12 * i, tag = dv.getUint16(e, le), type = dv.getUint16(e + 2, le), count = dv.getUint32(e + 4, le);
      if (type === 2) { const at = count <= 4 ? e + 8 : dv.getUint32(e + 8, le); tags.set(tag, new TextDecoder("utf-8", { fatal: true }).decode(t.subarray(at, at + count - 1))); }
      else if (type === 3) tags.set(tag, dv.getUint16(e + 8, le));
      else tags.set(tag, dv.getUint32(e + 8, le));
      if (tag === 0x8769) walk(dv.getUint32(e + 8, le));
    }
  };
  walk(dv.getUint32(4, le));
  return tags;
}
/** IPTC datasets of the 8BIM 0x0404 resource, keyed "record:dataset". */
function iptcSets(body: Uint8Array): Map<string, Uint8Array> {
  const b = body.subarray(14); // after "Photoshop 3.0\0"
  expect(starts(b, "8BIM")).toBe(true);
  expect([b[4], b[5]]).toEqual([4, 4]);
  const size = new DataView(b.buffer, b.byteOffset).getUint32(8), sets = new Map<string, Uint8Array>();
  for (let p = 12; p < 12 + size; ) {
    expect(b[p]).toBe(0x1c);
    const len = (b[p + 3] << 8) | b[p + 4];
    sets.set(`${b[p + 1]}:${b[p + 2]}`, b.subarray(p + 5, p + 5 + len));
    p += 5 + len;
  }
  return sets;
}

describe("Exif and IPTC in a JPEG copy (#22)", () => {
  const jfif = bytes(0xff, 0xe0, 0, 6, 0x4a, 0x46, 0x49, 0x46);
  const scanData = cat(bytes(0xff, 0xda, 0, 4, 1, 2), new Uint8Array(100_000).map((_, i) => i * 7), bytes(0xff, 0xd9));
  const scanned = () => cat(bytes(0xff, 0xd8), jfif, scannerExif(), oldXmp(), icc(), oldIptc(), bytes(0xff, 0xdb, 0, 4, 7, 7), scanData);
  async function exported(key: string, m: XmpMeta) {
    const orig = scanned();
    await E.BUCKET.put(key, orig);
    const r = (await withXmp(E.BUCKET, key, "jpg", m))!;
    const out = await readAll(r.body);
    expect(r.size).toBe(out.length);
    expect(new Uint8Array(await (await E.BUCKET.get(key)).arrayBuffer())).toEqual(orig); // R2 untouched
    expect(out.subarray(out.length - scanData.length)).toEqual(scanData); // image data byte-identical
    const { segs } = segments(out);
    const exif = segs.filter((s) => s.marker === 0xe1 && starts(s.body, "Exif\0\0"));
    const xmp = segs.filter((s) => s.marker === 0xe1 && starts(s.body, "http://ns.adobe.com/xap/1.0/\0"));
    const app13 = segs.filter((s) => s.marker === 0xed);
    return { out, segs, exif, xmp, app13 };
  }

  it("carries the description and the photo's date, not the scan date; keeps Orientation, JFIF and ICC", async () => {
    const { out, segs, exif, xmp, app13 } = await exported("test/exif-dated.jpg", meta({ caption: "At the café", description: "Ella's café, Zürich", date_earliest: "1962-07", date_latest: "1964" }));
    expect([exif.length, xmp.length, app13.length]).toEqual([1, 1, 1]);
    expect(segs.map((s) => s.marker)).toEqual([0xe0, 0xe1, 0xe1, 0xed, 0xe2, 0xdb]); // JFIF, Exif, XMP, IPTC, then the rest
    const tags = exifTags(exif[0].body);
    expect(tags.get(0x010e)).toBe("Ella's café, Zürich");
    expect(tags.get(0x0112)).toBe(6);
    expect([tags.get(0x0132), tags.get(0x9003), tags.get(0x9004)]).toEqual(Array(3).fill("1962:07:01 12:00:00"));
    expect(tags.has(0x010f)).toBe(false); // nothing else of the old Exif survives
    expect(tags.has(0x8825)).toBe(false); // no GPS
    const sets = iptcSets(app13[0].body);
    expect(sets.get("1:90")).toEqual(bytes(0x1b, 0x25, 0x47));
    expect(new TextDecoder().decode(sets.get("2:120"))).toBe("Ella's café, Zürich");
    expect(new TextDecoder().decode(sets.get("2:55"))).toBe("19620701");
    expect(new TextDecoder().decode(xmp[0].body)).toContain("<photoshop:DateCreated>1962-07</photoshop:DateCreated>");
    const all = new TextDecoder("latin1").decode(out);
    expect(all).not.toContain("2024:03:01");
    expect(all).not.toContain("2024-03-01");
    expect(all).not.toContain("20240301");
  });

  it("writes no date tags when undated; falls back to the caption", async () => {
    const { out, exif, app13 } = await exported("test/exif-undated.jpg", meta({ caption: "Otto on a bench." }));
    const tags = exifTags(exif[0].body);
    expect([...tags.keys()]).toEqual([0x010e, 0x0112]);
    expect(tags.get(0x010e)).toBe("Otto on a bench.");
    const sets = iptcSets(app13[0].body);
    expect(sets.has("2:55")).toBe(false);
    expect(new TextDecoder().decode(sets.get("2:120"))).toBe("Otto on a bench.");
    expect(new TextDecoder("latin1").decode(out)).not.toContain("2024");
  });

  it("with nothing to say keeps only Orientation and writes no IPTC", async () => {
    const { exif, app13 } = await exported("test/exif-empty.jpg", meta());
    expect([...exifTags(exif[0].body).entries()]).toEqual([[0x0112, 6]]);
    expect(app13.length).toBe(0);
  });

  it("cuts a very long caption on a character boundary", async () => {
    const { exif, app13 } = await exported("test/exif-long.jpg", meta({ description: "x" + "é".repeat(5000), date_earliest: "1970" }));
    const cap = exifTags(exif[0].body).get(0x010e) as string; // the decoder is fatal on a split character
    expect(cap).toBe("x" + "é".repeat(999)); // byte 2000 is mid-character: cut back to 1999
    expect(new TextDecoder("utf-8", { fatal: true }).decode(iptcSets(app13[0].body).get("2:120"))).toBe("x" + "é".repeat(999));
    expect(exifTags(exif[0].body).get(0x9003)).toBe("1970:01:01 12:00:00");
  });
  it("drops every original APP1, past fill bytes and odd Exif headers; keeps a big-endian Orientation", async () => {
    /** An Exif APP1 with this 6-byte header: Orientation 3, Make "Sal Cam", a GPS IFD pointer. Big-endian TIFF. */
    const gpsExif = (header: string) => {
      const t = new Uint8Array(64), dv = new DataView(t.buffer);
      t.set([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8]); dv.setUint16(8, 3);
      dv.setUint16(10, 0x010f); dv.setUint16(12, 2); dv.setUint32(14, 8); dv.setUint32(18, 50); t.set(txt("Sal Cam\0"), 50);
      dv.setUint16(22, 0x0112); dv.setUint16(24, 3); dv.setUint32(26, 1); dv.setUint16(30, 3);
      dv.setUint16(34, 0x8825); dv.setUint16(36, 4); dv.setUint32(38, 1); dv.setUint32(42, 58);
      return seg(0xe1, cat(txt(header), t));
    };
    const data = cat(bytes(0xff, 0xda, 0, 4, 1, 2), new Uint8Array(1000).fill(5), bytes(0xff, 0xd9));
    const orig = cat(bytes(0xff, 0xd8), jfif, bytes(0xff, 0xff), gpsExif("Exif\0\0"), bytes(0xff), gpsExif("Exif\0\xff"), bytes(0xff, 0xff), bytes(0xff, 0xdb, 0, 4, 7, 7), data);
    await E.BUCKET.put("test/exif-fill.jpg", orig);
    const out = await readAll((await withXmp(E.BUCKET, "test/exif-fill.jpg", "jpg", meta({ caption: "Nell" })))!.body);
    const { segs } = segments(out);
    expect(segs.map((s) => s.marker)).toEqual([0xe0, 0xe1, 0xe1, 0xed, 0xdb]);
    const exif = segs.filter((s) => s.marker === 0xe1 && starts(s.body, "Exif"));
    expect(exif.length).toBe(1);
    expect([...exifTags(exif[0].body).entries()]).toEqual([[0x010e, "Nell"], [0x0112, 3]]);
    const has = (seq: number[]) => out.some((_, i) => seq.every((v, j) => out[i + j] === v));
    expect(has([0x88, 0x25]) || has([0x25, 0x88])).toBe(false);
    expect(new TextDecoder("latin1").decode(out)).not.toContain("Sal Cam");
    expect(out.subarray(out.length - data.length)).toEqual(data);
  });
});
