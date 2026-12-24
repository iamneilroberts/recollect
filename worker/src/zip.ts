// A streamed ZIP writer for album downloads (#23). Entries are stored, not compressed (photos don't compress), and
// each entry's CRC-32 and size follow its data in a data descriptor (flag bit 3), so nothing is held in memory: bytes
// go out as they come from R2. No Zip64: the caller keeps a zip well under 4 GiB (viewing.ts MAX_ZIP_BYTES).

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array, crc = 0): number {
  let c = ~crc >>> 0;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

export type ZipFile = { name: string; body: ReadableStream<Uint8Array> | Uint8Array };

const FLAGS = 0x0808; // bit 3: sizes and CRC in a data descriptor; bit 11: UTF-8 names
const enc = new TextEncoder();

function bytes(size: number, fill: (v: DataView) => void): Uint8Array {
  const b = new Uint8Array(size);
  fill(new DataView(b.buffer));
  return b;
}

/** DOS date and time (local fields, here UTC) of a moment. */
function dos(d: Date): [number, number] {
  const time = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1);
  const date = ((Math.max(d.getUTCFullYear(), 1980) - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  return [time, date];
}

async function* chunks(body: ReadableStream<Uint8Array> | Uint8Array): AsyncGenerator<Uint8Array> {
  if (body instanceof Uint8Array) return yield body;
  const r = body.getReader();
  let done = false;
  try {
    for (;;) {
      const next = await r.read();
      if ((done = next.done)) return;
      yield next.value;
    }
  } finally {
    if (!done) await r.cancel().catch(() => {}); // the download stopped part way: let go of the R2 read
  }
}

/** The bytes of a zip holding these files, in order; an entry's body is read only when its turn comes. */
export async function* zipChunks(files: AsyncIterable<ZipFile>, at = new Date()): AsyncGenerator<Uint8Array> {
  const [time, date] = dos(at);
  const central: Uint8Array[] = [];
  let offset = 0;
  for await (const f of files) {
    const name = enc.encode(f.name);
    const start = offset;
    yield bytes(30, (v) => {
      v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true); v.setUint16(6, FLAGS, true); v.setUint16(8, 0, true);
      v.setUint16(10, time, true); v.setUint16(12, date, true); v.setUint16(26, name.length, true);
    });
    yield name;
    let crc = 0, size = 0;
    for await (const c of chunks(f.body)) {
      crc = crc32(c, crc);
      size += c.length;
      yield c;
    }
    yield bytes(16, (v) => { v.setUint32(0, 0x08074b50, true); v.setUint32(4, crc, true); v.setUint32(8, size, true); v.setUint32(12, size, true); });
    offset += 30 + name.length + size + 16;
    if (offset > 0xffffffff) throw new Error("zip too large");
    central.push(bytes(46, (v) => {
      v.setUint32(0, 0x02014b50, true); v.setUint16(4, 20, true); v.setUint16(6, 20, true); v.setUint16(8, FLAGS, true);
      v.setUint16(10, 0, true); v.setUint16(12, time, true); v.setUint16(14, date, true); v.setUint32(16, crc, true);
      v.setUint32(20, size, true); v.setUint32(24, size, true); v.setUint16(28, name.length, true); v.setUint32(42, start, true);
    }), name);
  }
  let cdSize = 0;
  for (const c of central) { cdSize += c.length; yield c; }
  const n = central.length / 2;
  yield bytes(22, (v) => {
    v.setUint32(0, 0x06054b50, true); v.setUint16(8, n, true); v.setUint16(10, n, true);
    v.setUint32(12, cdSize, true); v.setUint32(16, offset, true);
  });
}

/** A ReadableStream of an async generator's chunks; cancelling the stream (the download stopped) stops the generator. */
export function toStream(gen: AsyncGenerator<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      const { done, value } = await gen.next();
      if (done) ctl.close(); else ctl.enqueue(value);
    },
    async cancel() { await gen.return(undefined); },
  });
}
