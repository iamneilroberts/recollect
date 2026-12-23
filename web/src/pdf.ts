// Minimal PDF 1.4 writer: one JPEG per page, fitted inside an 18pt margin and centered.
export function jpegPagesToPdf(pages: { jpeg: Uint8Array; width: number; height: number }[], pageW = 612, pageH = 792): Blob {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let pos = 0;
  const put = (d: string | Uint8Array) => {
    const b = typeof d === "string" ? enc.encode(d) : d;
    chunks.push(b);
    pos += b.length;
  };
  const obj = (n: number, ...parts: (string | Uint8Array)[]) => {
    offsets[n] = pos;
    put(`${n} 0 obj\n`);
    parts.forEach(put);
    put("\nendobj\n");
  };
  const n = pages.length;
  // ids: 1 catalog, 2 pages, then per page i: page 3+3i, content 4+3i, image 5+3i
  put("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, `<< /Type /Pages /Count ${n} /Kids [${pages.map((_, i) => `${3 + 3 * i} 0 R`).join(" ")}] >>`);
  const m = 18;
  pages.forEach((p, i) => {
    const s = Math.min((pageW - 2 * m) / p.width, (pageH - 2 * m) / p.height);
    const w = p.width * s, h = p.height * s;
    const x = (pageW - w) / 2, y = (pageH - h) / 2;
    const content = `q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm /Im0 Do Q`;
    obj(3 + 3 * i, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /XObject << /Im0 ${5 + 3 * i} 0 R >> >> /Contents ${4 + 3 * i} 0 R >>`);
    obj(4 + 3 * i, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    obj(5 + 3 * i, `<< /Type /XObject /Subtype /Image /Width ${p.width} /Height ${p.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>\nstream\n`, p.jpeg, "\nendstream");
  });
  const count = 3 + 3 * n;
  const xref = pos;
  put(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let i = 1; i < count; i++) put(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  put(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(chunks as BlobPart[], { type: "application/pdf" });
}
