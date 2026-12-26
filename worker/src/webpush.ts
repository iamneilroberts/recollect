// Web Push on WebCrypto, no library: RFC 8291 message encryption (aes128gcm, RFC 8188) and RFC 8292 VAPID (an ES256
// JWT). The usual library (web-push) needs Node's crypto; this is the same few steps with crypto.subtle.

const te = new TextEncoder();

export const b64u = {
  enc: (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
  dec: (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)),
};

export const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};

/** HKDF-SHA-256 extract-then-expand: `bytes` of output. */
export async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, bytes * 8));
}

/** The content key and nonce both sides derive from the ECDH secret (RFC 8291 section 3.4). */
export async function contentKeys(ecdhSecret: Uint8Array, auth: Uint8Array, uaPublic: Uint8Array, asPublic: Uint8Array, salt: Uint8Array) {
  const ikm = await hkdf(auth, ecdhSecret, concat(te.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  return {
    cek: await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16),
    nonce: await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12),
  };
}

const RS = 4096;

/** Encrypt one push message for a subscription's p256dh (65-byte raw P-256 point) and auth (16 bytes). One record. */
export async function encrypt(plaintext: Uint8Array, p256dh: Uint8Array, auth: Uint8Array): Promise<Uint8Array> {
  if (plaintext.length > RS - 17) throw new Error("push payload too large");
  const as = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", as.publicKey)) as ArrayBuffer);
  const ua = await crypto.subtle.importKey("raw", p256dh, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: ua } as any, as.privateKey, 256));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const { cek, nonce } = await contentKeys(secret, auth, p256dh, asPublic, salt);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // 0x02: the last (and only) record's delimiter, no padding
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(plaintext, new Uint8Array([2]))));
  const head = new Uint8Array(21);
  head.set(salt);
  new DataView(head.buffer).setUint32(16, RS);
  head[20] = asPublic.length;
  return concat(head, asPublic, ct);
}

/** The Authorization header for a push service (RFC 8292): a JWT for the endpoint's origin, signed with the VAPID key. */
export async function vapidAuth(endpoint: string, publicKey: string, privateKey: string, subject: string, now: number) {
  const pub = b64u.dec(publicKey);
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: b64u.enc(pub.slice(1, 33)), y: b64u.enc(pub.slice(33, 65)), d: privateKey, ext: true },
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"],
  );
  const part = (o: object) => b64u.enc(te.encode(JSON.stringify(o)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })}`;
  // WebCrypto's ECDSA signature is r || s, which is what a JWS ES256 signature is
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te.encode(unsigned)));
  return `vapid t=${unsigned}.${b64u.enc(sig)}, k=${publicKey}`;
}

export type Sub = { endpoint: string; p256dh: string; auth: string };
export type Vapid = { publicKey: string; privateKey: string; subject: string };

/** Send one message; resolves to the push service's HTTP status. */
export async function sendPush(sub: Sub, payload: object, vapid: Vapid, now: number): Promise<number> {
  const body = await encrypt(te.encode(JSON.stringify(payload)), b64u.dec(sub.p256dh), b64u.dec(sub.auth));
  const r = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: await vapidAuth(sub.endpoint, vapid.publicKey, vapid.privateKey, vapid.subject, now),
      "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "86400", Urgency: "normal",
    },
    body,
  });
  await r.body?.cancel();
  return r.status;
}
