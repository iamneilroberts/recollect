import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(async ({ command }) => {
  // MOCK=1 npm run dev serves a fake API (dev-mock.ts); never part of the build.
  const mock = command === "serve" && process.env.MOCK === "1" ? [(await import("./dev-mock")).mockApi()] : [];
  return {
    plugins: [react(), ...mock],
    build: { outDir: "dist", emptyOutDir: true },
    server: { proxy: { "/api": "http://localhost:8787", "/img": "http://localhost:8787" } },
  };
});
