import { useEffect, useState } from "react";

/** Light is the default; dark is a choice kept in this browser (index.html applies it before paint).
 * The header button and the Settings switch share it, so a change in one shows in the other. */
function useDark(): [boolean, (on: boolean) => void] {
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme === "dark");
  useEffect(() => {
    const f = () => setDark(document.documentElement.dataset.theme === "dark");
    window.addEventListener("themechange", f);
    return () => window.removeEventListener("themechange", f);
  }, []);
  const set = (on: boolean) => {
    const t = on ? "dark" : "light";
    document.documentElement.dataset.theme = t;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", on ? "#1b1815" : "#faf7f2");
    try { localStorage.setItem("theme", t); } catch {}
    window.dispatchEvent(new Event("themechange"));
  };
  return [dark, set];
}

/** Header button (desktop; phones use the switch in Settings). */
export function ThemeToggle() {
  const [dark, set] = useDark();
  const label = dark ? "Switch to light mode" : "Switch to dark mode";
  return (
    <button type="button" className="themehead" onClick={() => set(!dark)} aria-label={label} title={label}>
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {dark
          ? <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>
          : <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />}
      </svg>
    </button>
  );
}

/** The same choice as a switch, for the Settings page. */
export function ThemeSetting() {
  const [dark, set] = useDark();
  return <label><input type="checkbox" checked={dark} onChange={(e) => set(e.target.checked)} /> Dark mode (on this device)</label>;
}
