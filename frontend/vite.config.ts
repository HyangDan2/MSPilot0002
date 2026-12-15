import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const base = process.env.VITE_BASE_PATH || "/agentplace/";

export default defineConfig({
  plugins: [react()],
  base,
  build: {
    outDir: "../backend/static",
    emptyOutDir: true,
  },
});
