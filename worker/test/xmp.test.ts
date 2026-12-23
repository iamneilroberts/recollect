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

  it("JPEG: splices the segment after JFIF+Exif, streams the rest, leaves R2 untouched", async () => {
    const app0 = bytes(0xff, 0xe0, 0, 6, 1, 2, 3, 4);
    const exif = cat(bytes(0xff, 0xe1, 0, 10), txt("Exif\0\0"), bytes(9, 9));
    const rest = cat(bytes(0xff, 0xdb, 0, 4, 7, 7), new Uint8Array(200_000).fill(5), bytes(0xff, 0xd9));
    const orig = cat(bytes(0xff, 0xd8), app0, exif, rest);
    expect(jpegInsertPoint(orig.subarray(0, 65536))).toBe(2 + app0.length + exif.length);
    await E.BUCKET.put("test/xmp.jpg", orig);
    const r = (await withXmp(E.BUCKET, "test/xmp.jpg", "jpg", "<x/>"))!;
    const out = await readAll(r.body);
    const pt = 2 + app0.length + exif.length;
    const seg = out.subarray(pt, out.length - (orig.length - pt));
    expect(seg.subarray(0, 2)).toEqual(bytes(0xff, 0xe1));
    expect(new TextDecoder().decode(seg)).toContain("http://ns.adobe.com/xap/1.0/\0<x/>");
    expect(cat(out.subarray(0, pt), out.subarray(pt + seg.length))).toEqual(orig);
    expect(r.size).toBe(out.length);
    expect(new Uint8Array(await (await E.BUCKET.get("test/xmp.jpg")).arrayBuffer())).toEqual(orig);
  });

  it("PNG: iTXt right after IHDR with a valid CRC", async () => {
    expect(crc32(txt("IEND"))).toBe(0xae426082);
    const sig = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    const ihdr = chunk("IHDR", new Uint8Array(13));
    const orig = cat(sig, ihdr, chunk("IDAT", new Uint8Array(100).fill(3)), chunk("IEND", new Uint8Array(0)));
    await E.BUCKET.put("test/xmp.png", orig);
    const r = (await withXmp(E.BUCKET, "test/xmp.png", "png", "<x/>"))!;
    const out = await readAll(r.body);
    const ins = pngXmpChunk("<x/>");
    expect(r.size).toBe(orig.length + ins.length);
    expect(out.subarray(33, 33 + ins.length)).toEqual(ins);
    expect(new TextDecoder().decode(ins.subarray(4, 8))).toBe("iTXt");
    const dv = new DataView(ins.buffer, ins.byteOffset);
    expect(dv.getUint32(ins.length - 4)).toBe(crc32(ins.subarray(4, ins.length - 4)));
    expect(cat(out.subarray(0, 33), out.subarray(33 + ins.length))).toEqual(orig);
  });

  it("returns null for tif and for non-JPEG bytes", async () => {
    await E.BUCKET.put("test/xmp.tif", txt("II*\0 whatever"));
    expect(await withXmp(E.BUCKET, "test/xmp.tif", "tif", "<x/>")).toBeNull();
    expect(await withXmp(E.BUCKET, "test/xmp.tif", "jpg", "<x/>")).toBeNull();
    expect(await withXmp(E.BUCKET, "test/missing.jpg", "jpg", "<x/>")).toBeNull();
  });
});
