// Shows the first `limit` items of a long list with a "+ N more" button; open, it shows them all and "Show fewer".
import { useState, type ReactNode } from "react";

export function Capped({ items, limit = 20, btn = "chip", onToggle }: { items: ReactNode[]; limit?: number; btn?: string; onToggle?: (open: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const flip = () => { setOpen(!open); onToggle?.(!open); };
  return (
    <>
      {open ? items : items.slice(0, limit)}
      {items.length > limit && <button type="button" className={btn} aria-expanded={open} onClick={flip}>{open ? "Show fewer" : `+ ${items.length - limit} more`}</button>}
    </>
  );
}
