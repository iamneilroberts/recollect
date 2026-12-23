import { useCallback, useEffect, useState } from "react";
import { api, usePoll } from "./api";

// Scanner control from the app (#2). The app never talks to the homelab: a command waits on the Worker until the
// homelab picks it up, and the homelab reports how the scanner is doing (#1).
export type Station = {
  loop: "running" | "stopped" | "failed" | "unknown";
  state: "waiting" | "scanning" | "misfeed" | "jam" | "no_scanner" | "error" | "unknown";
  resolution: number | null; last_scan_at: number | null; scans: number | null; error: string | null; error_at: number | null;
  flatbed: { configured: boolean; film: boolean }; next_back?: boolean; reported_at: number; online: boolean;
};
type Command = { id: string; command: string; args: Record<string, unknown>; by: string; state: "queued" | "running" | "done" | "failed"; error: string | null; created_at: number };
export type ScannerView = { station: Station | null; commands: Command[] };

export const scannerCommand = (body: Record<string, unknown>) => api("POST", "/api/scanner/commands", body);

const ago = (ms: number) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
};

/** The scanner's report, polled often while a command waits. */
export function useScanner() {
  const [view, setView] = useState<ScannerView | null>(null);
  const load = useCallback(() => api<ScannerView>("GET", "/api/scanner").then(setView).catch(() => {}), []);
  useEffect(() => { load(); }, [load]);
  // quick while a command sent in the last minute waits, then every 10 s (the Worker drops it after 15 minutes)
  const fresh = !!view?.commands.some((c) => (c.state === "queued" || c.state === "running") && Date.now() - c.created_at < 60_000);
  usePoll(load, fresh ? 2000 : 10000, true);
  return { view, reload: load };
}

const SAY: Record<string, string> = {
  waiting: "Ready. Put in a print.",
  scanning: "Scanning a print…",
  misfeed: "A print did not go through.",
  jam: "A print is stuck.",
  no_scanner: "The scanner is not connected or is switched off.",
  error: "The scanner has a problem.",
};
const DO: Record<string, string> = { start: "turn the scanner on", stop: "turn the scanner off", settings: "change the resolution", flatbed: "scan the flatbed", back: "set up the next scan" };

/** What the scanner is doing, its last problem, and its settings. Nothing when the homelab has no scanner control. */
export function ScannerPanel({ view, reload }: { view: ScannerView | null; reload: () => void }) {
  const [error, setError] = useState("");
  const [film, setFilm] = useState(false);
  const [fdpi, setFdpi] = useState(600);
  const st = view?.station;
  if (!st) return null;
  const pending = view!.commands.find((c) => c.state === "queued" || c.state === "running");
  const failed = view!.commands[0]?.state === "failed" && view!.commands[0].error !== "replaced by a newer command" ? view!.commands[0] : null;
  const run = async (body: Record<string, unknown>) => {
    setError("");
    try { await scannerCommand(body); } catch (e) { setError((e as Error).message); }
    reload();
  };
  const on = st.loop === "running";
  const problem = ["misfeed", "jam", "no_scanner", "error"].includes(st.state);

  return (
    <div className="scanner">
      {!st.online ? (
        <p className="sub">The homelab last checked in {ago(st.reported_at)}. Commands wait until it is back.</p>
      ) : (
        <p className="sub">
          Scanner: {on ? (problem ? <strong className="error">{st.error ?? SAY[st.state]}</strong> : SAY[st.state] ?? "on.") : st.loop === "failed" ? <strong className="error">it stopped with an error.</strong> : "off."}
          {st.last_scan_at && <> · last scan {ago(st.last_scan_at)}</>}
          {on && !problem && st.error && st.error_at && <> · last problem {ago(st.error_at)}: {st.error}</>}
        </p>
      )}
      {pending && <p className="hint">Waiting for the homelab to {DO[pending.command] ?? pending.command}…</p>}
      {failed && <p className="error">Could not {DO[failed.command] ?? failed.command}: {failed.error}</p>}
      {error && <p className="error">{error}</p>}
      <details>
        <summary>Scanner settings</summary>
        <div className="row">
          <button className="big" disabled={!!pending} onClick={() => run({ command: on ? "stop" : "start" })}>{on ? "Turn scanner off" : "Turn scanner on"}</button>
          <label>
            Resolution
            <select className="pick" value={st.resolution ?? 300} disabled={!!pending} onChange={(e) => run({ command: "settings", resolution: Number(e.target.value) })}>
              <option value={300}>300 dpi (normal)</option>
              <option value={600}>600 dpi (small prints, slower)</option>
            </select>
          </label>
        </div>
        <label className="check">
          <input type="checkbox" checked={!!st.next_back} disabled={!!pending} onChange={(e) => run({ command: "back", on: e.target.checked })} /> Next scan is the back of the last one
        </label>
        <p className="hint">Turn over the print you just scanned and feed it in again. That scan is kept with the photo as its back, and this turns off by itself.</p>
        {st.flatbed.configured && (
          <>
            <h4>Flatbed</h4>
            <p className="hint">Lay prints face down with a finger's width between them; a dark sheet behind them helps. Each print becomes its own photo in the batch that is scanning.</p>
            <div className="row">
              {st.flatbed.film && (
                <label>
                  What's on the glass
                  <select className="pick" value={film ? "film" : "flatbed"} onChange={(e) => { setFilm(e.target.value === "film"); setFdpi(e.target.value === "film" ? 2400 : 600); }}>
                    <option value="flatbed">Prints</option>
                    <option value="film">Negatives or slides (film unit)</option>
                  </select>
                </label>
              )}
              <label>
                Resolution
                <select className="pick" value={fdpi} onChange={(e) => setFdpi(Number(e.target.value))}>
                  {[300, 600, 1200, 2400].map((d) => <option key={d} value={d}>{d} dpi</option>)}
                </select>
              </label>
              <button className="big" disabled={!!pending} onClick={() => run({ command: "flatbed", source: film ? "film" : "flatbed", resolution: fdpi, mode: "color" })}>Scan the flatbed</button>
            </div>
          </>
        )}
      </details>
    </div>
  );
}
