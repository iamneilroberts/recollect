import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./style.css";

createRoot(document.getElementById("root")!).render(<App />);

// phone notifications only (public/sw.js has no fetch handler and caches nothing)
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
