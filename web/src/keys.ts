import { useEffect, useRef } from "react";

/** Single-key shortcuts for desktop. Keys are ignored while someone types in a field or holds Ctrl, Alt or Cmd. */
export function useKeys(keys: Record<string, (e: KeyboardEvent) => void>) {
  const ref = useRef(keys);
  ref.current = keys;
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.altKey || e.metaKey || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const f = ref.current[e.key.length === 1 ? e.key.toLowerCase() : e.key];
      if (f) { e.preventDefault(); f(e); }
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, []);
}

/** Press the enabled button marked data-key={k} inside el, if there is one. */
export const press = (el: Element | null | undefined, k: string) =>
  el?.querySelector<HTMLButtonElement>(`button[data-key="${k}"]:not(:disabled)`)?.click();
