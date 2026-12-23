import { useState } from "react";

/**
 * A sensitive photo (#20) wherever it shows: blurred with a label until tapped; that tap only reveals it (it does not
 * open a link the image sits in). Use it around every thumbnail, crop or full image that may be sensitive.
 */
export function Blur({ on, box, children }: { on?: boolean; box?: boolean; children: React.ReactNode }) {
  const [shown, setShown] = useState(false);
  if (!on || shown) return <>{children}</>;
  return (
    // box: for an image that stands alone (no positioned frame around it), so the label sits on the image
    <span className={box ? "sens box" : "sens"} onClickCapture={(e) => { e.preventDefault(); e.stopPropagation(); setShown(true); }}>
      {children}
      <span className="sens-label">Sensitive · tap to show</span>
    </span>
  );
}
