import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    proxy: {
      "/api": {
        target: process.env.API_TARGET || "http://127.0.0.1:3000",
        changeOrigin: true,
        // Lab control runs over a WebSocket at /api/lab/ws.
        ws: true,
      },
    },
  },
});
