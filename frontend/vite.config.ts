import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const base = process.env.VITE_BASE_PATH || "/agentplace/";

export default defineConfig({
  plugins: [react()],
  base,
  // Security: loopback only. Never pass --host or expose the dev server publicly.
  server: {
    host: "127.0.0.1",
  },
  preview: {
    host: "127.0.0.1",
  },
  build: {
    outDir: "../backend/static",
    emptyOutDir: true,
  },
});
