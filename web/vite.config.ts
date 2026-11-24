import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5175,
    proxy: {
      "/v1": "http://127.0.0.1:4520",
      "/healthz": "http://127.0.0.1:4520",
      "/.well-known": "http://127.0.0.1:4520",
    },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
  },
});
