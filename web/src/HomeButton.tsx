/** The Home tab's house (24-unit grid, drawn with currentColor). */
export const HOME_ICON = "M3 11l9-8 9 8M5 9.5V21h5v-6h4v6h5V9.5";

/** One tap to Home from a screen that covers the tab bar (photo view, the help feed, a slideshow). */
export function HomeButton({ className = "" }: { className?: string }) {
  return (
    <a className={"homego " + className} href="#/" aria-label="Home"
      onClick={() => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); }}>
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={HOME_ICON} />
      </svg>
    </a>
  );
}
