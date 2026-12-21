import { useEffect, useRef, useState } from "react";

export async function api<T = unknown>(method: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) {
    let msg = `HTTP ${r.status}`;
    try {
      const j = await r.json();
      if (j && typeof j.error === "string") msg = j.error;
    } catch {}
    throw new Error(msg);
  }
  return (await r.json()) as T;
}

export type Rot = 0 | 90 | 180 | 270;
export type ImgInfo = { id: string; rotation: number; copies_v: number };

export type Priors = {
  people: { name: string; relation: string | null }[];
  place: { name?: string | null; city?: string | null; state?: string | null; country?: string | null } | null;
  date_earliest: string | null;
  date_latest: string | null;
  event: string | null;
  evidence?: unknown;
};

export type Batch = {
  id: string;
  title: string;
  context: string;
  physical_source: string | null;
  priors: Priors | null;
  priors_status: "none" | "parsing" | "ready" | "edited" | "failed";
  active: boolean;
};

export type BatchPhoto = ImgInfo & { seq: number; back_of: string | null; width?: number; height?: number };

export const imgUrl = (kind: "thumb" | "web", p: ImgInfo) => `/img/${kind}/${p.id}?v=${p.copies_v ?? 1}`;

/** Call fn now and every `ms` while `on` is true. */
export function usePoll(fn: () => void, ms: number, on: boolean) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => ref.current(), ms);
    return () => clearInterval(t);
  }, [ms, on]);
}

export function useHash() {
  const [h, setH] = useState(location.hash || "#/");
  useEffect(() => {
    const f = () => setH(location.hash || "#/");
    addEventListener("hashchange", f);
    return () => removeEventListener("hashchange", f);
  }, []);
  return h;
}
