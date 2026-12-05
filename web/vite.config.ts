import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // Dev only: the demo API runs in `pnpm dev:api` (production: the Vercel function at the same path).
  // changeOrigin false: keep the browser's Host so the API's same-origin check (Origin host == Host) holds, as on Vercel.
  server: { proxy: { "/api": { target: "http://127.0.0.1:3001", changeOrigin: false } } },
});
